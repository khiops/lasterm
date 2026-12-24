import { type Host, toSnakeCase } from "@lasterm/shared";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type App, createApp, h, nextTick } from "vue";
import { getColorFromLabel } from "../composables/useHostIcon.js";
import { useAuthStore } from "../stores/auth.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import { useHostsStore } from "../stores/hosts.js";
import HostModal from "./HostModal.vue";

// Replicate the connectionTabHasError logic as a pure function
interface TabValidationInput {
	type: "local" | "ssh";
	sshHost: string;
	sshAuth: "agent" | "key" | "password";
	sshKeyPath: string;
}

function connectionTabHasError(form: TabValidationInput): boolean {
	if (form.type === "ssh") {
		if (!form.sshHost) return true;
		if (form.sshAuth === "key" && !form.sshKeyPath) return true;
	}
	return false;
}

// Replicate the first-errored-tab logic (EFF-08/SC-10b)
function firstErroredTab(
	form: TabValidationInput,
): "connection" | "terminal" | "appearance" | null {
	if (connectionTabHasError(form)) return "connection";
	// Terminal and Appearance have no required fields
	return null;
}

describe("HostModal tab logic", () => {
	it("connectionTabHasError returns true when sshHost is empty", () => {
		expect(
			connectionTabHasError({
				type: "ssh",
				sshHost: "",
				sshAuth: "agent",
				sshKeyPath: "",
			}),
		).toBe(true);
	});

	it("connectionTabHasError returns true when key auth but no keyPath", () => {
		expect(
			connectionTabHasError({
				type: "ssh",
				sshHost: "10.0.0.1",
				sshAuth: "key",
				sshKeyPath: "",
			}),
		).toBe(true);
	});

	it("connectionTabHasError returns false when valid", () => {
		expect(
			connectionTabHasError({
				type: "ssh",
				sshHost: "10.0.0.1",
				sshAuth: "agent",
				sshKeyPath: "",
			}),
		).toBe(false);
	});

	it("SC-10b: firstErroredTab returns connection when hostname empty", () => {
		expect(
			firstErroredTab({
				type: "ssh",
				sshHost: "",
				sshAuth: "agent",
				sshKeyPath: "",
			}),
		).toBe("connection");
	});

	it("firstErroredTab returns null when all valid", () => {
		expect(
			firstErroredTab({
				type: "ssh",
				sshHost: "10.0.0.1",
				sshAuth: "key",
				sshKeyPath: "~/.ssh/id_rsa",
			}),
		).toBeNull();
	});

	it("connectionTabHasError returns false for local type", () => {
		expect(
			connectionTabHasError({
				type: "local",
				sshHost: "",
				sshAuth: "key",
				sshKeyPath: "",
			}),
		).toBe(false);
	});
});

// ─── The dialog, mounted ─────────────────────────────────────────────────────
//
// Mounted with its real stores. Only the request to the hub is stood in for,
// at fetch, which is what hubFetch calls outside the desktop.

const STAMP = "2026-09-29T00:00:00.000Z";

const LOCAL: Host = {
	id: "01LOCALHOST0000000000000000",
	type: "local",
	label: "local",
	iconType: "auto",
	trustRemoteHints: "apply",
	sortOrder: 0,
	os: "windows",
	arch: "x64",
	createdAt: STAMP,
	updatedAt: STAMP,
};

const SSH: Host = {
	...LOCAL,
	id: "01SSHHOST000000000000000000",
	type: "ssh",
	label: "pi",
	sshHost: "192.168.1.20",
	sshAuth: "agent",
	os: "linux",
	arch: "arm64",
};

let app: App | null = null;
let root: HTMLElement;

function mountModal(editHost: Host | null = null) {
	const pinia = createPinia();
	setActivePinia(pinia);
	useHostsStore().hosts = [{ ...LOCAL }, { ...SSH }];
	const onSaved = vi.fn();
	const onClose = vi.fn();
	root = document.createElement("div");
	document.body.appendChild(root);
	app = createApp({ render: () => h(HostModal, { visible: true, editHost, onSaved, onClose }) });
	app.use(pinia);
	app.mount(root);
	return { onSaved, onClose };
}

/** The dialog is teleported to the body. */
function el<T extends Element = HTMLElement>(selector: string): T | null {
	return document.body.querySelector<T>(selector);
}

function shown(element: HTMLElement | null): boolean {
	return element !== null && element.style.display !== "none";
}

/** Every promise the save chains, settled. */
function settle(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
	localStorage.clear();
});

afterEach(() => {
	app?.unmount();
	app = null;
	root?.remove();
	vi.restoreAllMocks();
	document.documentElement.removeAttribute("lang");
});

describe("HostModal for the local host (#656)", () => {
	it("opens on its identity, with no connection to set up", () => {
		mountModal(LOCAL);
		expect(el("#tab-connection")).toBeNull();
		expect(el("#panel-connection")).toBeNull();
		expect(el("input[placeholder='192.168.1.100']")).toBeNull();
		expect(el("#tab-terminal")).not.toBeNull();
		expect(el("#tab-appearance")?.getAttribute("aria-selected")).toBe("true");
		const appearance = el("#panel-appearance");
		expect(shown(appearance)).toBe(true);
		expect(appearance?.textContent).toContain("Host Identity");
		expect(appearance?.querySelector("input[type='color']")).not.toBeNull();
		for (const iconType of ["auto", "emoji", "image"]) {
			expect(appearance?.querySelector(`input[type='radio'][value='${iconType}']`)).not.toBeNull();
		}
	});

	it("keeps the terminal settings that apply to it, and no remote hints", () => {
		mountModal(LOCAL);
		const terminal = el("#panel-terminal");
		expect(terminal?.textContent).toContain("Elevation Method");
		expect(terminal?.textContent).toContain("Default Shell");
		expect(terminal?.textContent).not.toContain("Remote Hints");
	});

	it("saves the colour and emoji it is given, and nothing of SSH", async () => {
		// The host as the hub answers the update: snake_case, as on the wire.
		const answer = {
			id: LOCAL.id,
			type: "local",
			label: "local",
			icon_type: "emoji",
			icon_value: "🚀",
			color: "#ff8800",
			trust_remote_hints: "apply",
			sort_order: 0,
			os: "windows",
			arch: "x64",
			created_at: STAMP,
			updated_at: STAMP,
		};
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(JSON.stringify(answer), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			}),
		);
		const { onSaved, onClose } = mountModal(LOCAL);

		const color = el<HTMLInputElement>("#panel-appearance input[type='color']");
		if (!color) throw new Error("no colour input");
		color.value = "#ff8800";
		color.dispatchEvent(new Event("input"));
		const emojiRadio = el<HTMLInputElement>("#panel-appearance input[type='radio'][value='emoji']");
		if (!emojiRadio) throw new Error("no emoji choice");
		emojiRadio.checked = true;
		emojiRadio.dispatchEvent(new Event("change"));
		await nextTick();
		const emoji = el<HTMLInputElement>("#icon-value");
		if (!emoji) throw new Error("no emoji input");
		emoji.value = "🚀";
		emoji.dispatchEvent(new Event("input"));
		await nextTick();

		el<HTMLButtonElement>(".host-modal .btn-primary")?.click();
		await settle();

		expect(fetchSpy).toHaveBeenCalledTimes(1);
		const [url, init] = fetchSpy.mock.calls[0] ?? [];
		expect(String(url)).toBe(`/api/hosts/${LOCAL.id}`);
		expect(init?.method).toBe("PUT");
		const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
		// What was changed, and nothing else (#789).
		expect(body).toEqual({ color: "#ff8800", icon_type: "emoji", icon_value: "🚀" });
		expect(onSaved).toHaveBeenCalledWith(
			expect.objectContaining({
				id: LOCAL.id,
				color: "#ff8800",
				iconType: "emoji",
				iconValue: "🚀",
			}),
		);
		expect(onClose).toHaveBeenCalled();
	});
});

describe("HostModal visual profile: a border in the host's colour (#663)", () => {
	/** The local host, with a border of a colour of its own and another setting beside it. */
	const BORDERED: Host = {
		...LOCAL,
		profileJson: JSON.stringify({
			fontSize: 15,
			visualProfile: {
				preset: "custom",
				banner: { enabled: false, text: "", bgColor: "#e06c75", textColor: "#ffffff" },
				border: { style: "subtle", color: "#123456" },
				tint: { enabled: false, color: "#e06c75", opacity: 0 },
			},
		}),
	};

	function check(selector: string, checked: boolean): void {
		const box = el<HTMLInputElement>(selector);
		if (!box) throw new Error(`no ${selector}`);
		box.checked = checked;
		box.dispatchEvent(new Event("change"));
	}

	it("shows the host's colour as its badge has it, and follows the one being picked", async () => {
		mountModal(BORDERED);
		expect(el<HTMLInputElement>("#panel-appearance input.border-inherit")?.checked).toBe(false);
		check("#panel-appearance input.border-inherit", true);
		await nextTick();
		// The local host has no colour: its badge, and so its border, take the label's.
		expect(el(".host-swatch")?.getAttribute("aria-label")).toBe(
			`Host color ${getColorFromLabel("local")}`,
		);

		const identity = el<HTMLInputElement>("#host-color");
		if (!identity) throw new Error("no host colour input");
		identity.value = "#ff8800";
		identity.dispatchEvent(new Event("input"));
		await nextTick();
		expect(el(".host-swatch")?.getAttribute("aria-label")).toBe("Host color #ff8800");
	});

	it("saves no border colour once Use host color is checked again", async () => {
		const answer = {
			id: LOCAL.id,
			type: "local",
			label: "local",
			icon_type: "auto",
			trust_remote_hints: "apply",
			sort_order: 0,
			os: "windows",
			arch: "x64",
			created_at: STAMP,
			updated_at: STAMP,
		};
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(JSON.stringify(answer), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			}),
		);
		mountModal(BORDERED);
		check("#panel-appearance input.border-inherit", true);
		await nextTick();

		el<HTMLButtonElement>(".host-modal .btn-primary")?.click();
		await settle();

		expect(fetchSpy).toHaveBeenCalledTimes(1);
		const [, init] = fetchSpy.mock.calls[0] ?? [];
		const body = JSON.parse(String(init?.body)) as { profile_json: string };
		const saved = JSON.parse(body.profile_json) as {
			fontSize: number;
			visualProfile: { border: unknown };
		};
		expect(saved.visualProfile.border).toEqual({ style: "subtle", color: "" });
		expect(saved.fontSize).toBe(15);
	});

	it("sends no member of a stored profile that is not an object (#848)", async () => {
		const answer = {
			id: LOCAL.id,
			type: "local",
			label: "local",
			icon_type: "auto",
			trust_remote_hints: "apply",
			sort_order: 0,
			os: "windows",
			arch: "x64",
			created_at: STAMP,
			updated_at: STAMP,
		};
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(JSON.stringify(answer), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			}),
		);
		mountModal({ ...LOCAL, profileJson: "[1]" });
		const tint = [
			...document.body.querySelectorAll<HTMLInputElement>(
				'#panel-appearance input[type="checkbox"]',
			),
		].find((box) => box.closest("label")?.textContent?.includes("Enable background tint"));
		if (!tint) throw new Error("no tint checkbox");
		tint.checked = true;
		tint.dispatchEvent(new Event("change"));
		await nextTick();

		el<HTMLButtonElement>(".host-modal .btn-primary")?.click();
		await settle();

		expect(fetchSpy).toHaveBeenCalledTimes(1);
		const [, init] = fetchSpy.mock.calls[0] ?? [];
		const body = JSON.parse(String(init?.body)) as { profile_json: string };
		expect(Object.keys(JSON.parse(body.profile_json))).toEqual(["visualProfile"]);
	});
});

describe("HostModal for an SSH host", () => {
	it("still opens on its connection, with its remote hints", () => {
		mountModal(SSH);
		expect(el("#tab-connection")?.getAttribute("aria-selected")).toBe("true");
		expect(shown(el("#panel-connection"))).toBe(true);
		expect(shown(el("#panel-appearance"))).toBe(false);
		expect(el("#panel-terminal")?.textContent).toContain("Remote Hints");
	});
});

describe("HostModal on a host whose SSH server refuses socket forwarding (#765)", () => {
	it("says the agent is reached through a relay and its terminals outlive the connection (#755)", async () => {
		mountModal(SSH);
		useHostsStore().rememberSocketForwardingRefused(SSH.id, true);
		await nextTick();

		const note = [...document.body.querySelectorAll(".auth-note")]
			.map((p) => p.textContent?.replace(/\s+/g, " ").trim() ?? "")
			.find((text) => text.includes("refuses socket forwarding"));
		expect(note).toBe(
			"This host's SSH server refuses socket forwarding (AllowStreamLocalForwarding or DisableForwarding in its sshd_config). Lasterm reaches the agent through a relay over the SSH command channel instead: one more process on the host while connected. Its terminals still outlive the connection. See Configuring an SSH server for Lasterm.",
		);
	});

	it("links to the guide to configuring an SSH server for Lasterm", async () => {
		mountModal(SSH);
		useHostsStore().rememberSocketForwardingRefused(SSH.id, true);
		await nextTick();

		const links = [
			...(el("#panel-connection")?.querySelectorAll<HTMLAnchorElement>("a[href]") ?? []),
		];
		expect(links.map((a) => [a.textContent?.trim(), a.getAttribute("href")])).toEqual([
			[
				"Configuring an SSH server for Lasterm",
				"https://github.com/khiops/lasterm/blob/main/docs/SSH_SERVER.md#keeping-the-agent-running-79",
			],
		]);
	});
});

describe("HostModal on a Windows host that keeps no daemon (#755)", () => {
	/** The host dialog's note on it, whitespace folded, or undefined. */
	function note(): string | undefined {
		return [...document.body.querySelectorAll(".auth-note")]
			.map((p) => p.textContent?.replace(/\s+/g, " ").trim() ?? "")
			.find((text) => text.includes("keep its agent running"));
	}

	// AC-W2. Mutation: a note that does not follow the store.
	it("says why while the hub says so, and not after", async () => {
		mountModal({ ...SSH, os: "windows", sshRemoteDaemon: true });
		const store = useHostsStore();
		store.rememberRemoteDaemonUnavailable(
			SSH.id,
			"this SSH session's job does not allow a process to break away; the daemon would end with the connection",
		);
		await nextTick();
		expect(note()).toBe(
			"This host does not let Lasterm keep its agent running (this SSH session's job does not allow a process to break away; the daemon would end with the connection); its terminals run over the connection and end with it.",
		);

		store.rememberRemoteDaemonUnavailable(SSH.id, undefined);
		await nextTick();
		expect(note()).toBeUndefined();
	});
});

describe("HostModal on a host served by an agent from before an update (#1185)", () => {
	it("holds no way to replace the agent: that is the host menu's", async () => {
		mountModal(SSH);
		useHostsStore().rememberOutdatedAgent(SSH.id, { running: "0.15.0", expected: "0.15.1" });
		await nextTick();

		expect(el(".outdated-agent")).toBeNull();
		expect(document.body.textContent).not.toContain("Replace it now");
	});
});

describe("HostModal remote daemon choice", () => {
	function selectWithOption(text: string): HTMLSelectElement {
		const select = Array.from(document.body.querySelectorAll<HTMLSelectElement>("select")).find(
			(candidate) => Array.from(candidate.options).some((option) => option.textContent === text),
		);
		if (!select) throw new Error(`no select with ${text}`);
		return select;
	}

	function choose(select: HTMLSelectElement, value: string): void {
		select.value = value;
		select.dispatchEvent(new Event("change"));
	}

	async function prepareNewHost(): Promise<() => Promise<Record<string, unknown>>> {
		const answer = {
			...SSH,
			id: "01NEWSSHHOST00000000000000",
			label: "daemon-host",
			ssh_host: "10.0.0.8",
			ssh_auth: "agent",
			ssh_remote_daemon: true,
			created_at: STAMP,
			updated_at: STAMP,
		};
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(JSON.stringify(answer), {
				status: 201,
				headers: { "Content-Type": "application/json" },
			}),
		);
		mountModal();
		const name = el<HTMLInputElement>("input[placeholder='prod-server']");
		const host = el<HTMLInputElement>("input[placeholder='192.168.1.100']");
		if (!name || !host) throw new Error("no new-host inputs");
		name.value = "daemon-host";
		name.dispatchEvent(new Event("input"));
		host.value = "10.0.0.8";
		host.dispatchEvent(new Event("input"));
		choose(selectWithOption("SSH Agent"), "agent");
		await nextTick();
		return () =>
			new Promise((resolve) => {
				const save = el<HTMLButtonElement>(".host-modal .btn-primary");
				if (!save) throw new Error("no save button");
				save.click();
				setTimeout(() => {
					const [, init] = fetchSpy.mock.calls[0] ?? [];
					resolve(JSON.parse(String(init?.body)));
				}, 0);
			});
	}

	it("discloses the preselected Yes choice and saves true for a new host", async () => {
		const save = await prepareNewHost();
		expect(el("#panel-connection")?.textContent).toContain(
			"30 minutes with no terminal and no hub connected",
		);
		const body = await save();
		expect(body).toHaveProperty("ssh_remote_daemon", true);
	});

	it("saves false after choosing No", async () => {
		const save = await prepareNewHost();
		choose(selectWithOption("No — leave nothing behind"), "no");
		expect(await save()).toHaveProperty("ssh_remote_daemon", false);
	});

	it("saves null after choosing Follow the global setting", async () => {
		const save = await prepareNewHost();
		choose(selectWithOption("Follow the global setting"), "");
		expect(await save()).toHaveProperty("ssh_remote_daemon", null);
	});

	// #755 AC-W4. Mutation: the M3 exclusion, which hid the choice for Windows.
	it("offers the choice for Windows and saves the answer", async () => {
		const save = await prepareNewHost();
		choose(selectWithOption("Windows"), "windows");
		await nextTick();
		choose(selectWithOption("Yes — terminals survive the connection"), "yes");
		expect(el("#panel-connection")?.textContent).not.toContain("Not available on Windows hosts");
		// No systemd advice for a Windows host.
		expect(el("#panel-connection")?.textContent).not.toContain("loginctl");
		expect(el("#panel-connection")?.textContent).not.toContain("systemd");
		expect(await save()).toHaveProperty("ssh_remote_daemon", true);
	});

	it("offers the choice when editing a Windows host", () => {
		mountModal({ ...SSH, os: "windows", sshRemoteDaemon: true });
		expect(document.body.querySelector("select option[value='yes']")).not.toBeNull();
	});
});

describe("HostModal when the hub refuses a save (#703)", () => {
	/** The hub's refusal, as it sends one. */
	function refusal(code: string, message: string): Response {
		return new Response(JSON.stringify({ error: { code, message } }), {
			status: 409,
			headers: { "Content-Type": "application/json" },
		});
	}

	/** The SSH host as the hub answers its update, snake_case as on the wire. */
	function stored(label: string): Response {
		return new Response(
			JSON.stringify({
				id: SSH.id,
				type: "ssh",
				label,
				ssh_host: "192.168.1.20",
				ssh_auth: "agent",
				icon_type: "auto",
				trust_remote_hints: "apply",
				sort_order: 0,
				os: "linux",
				arch: "arm64",
				created_at: STAMP,
				updated_at: STAMP,
			}),
			{ status: 200, headers: { "Content-Type": "application/json" } },
		);
	}

	function type(selector: string, value: string): void {
		const input = el<HTMLInputElement>(selector);
		if (!input) throw new Error(`no ${selector}`);
		input.value = value;
		input.dispatchEvent(new Event("input"));
	}

	async function clickSave(): Promise<void> {
		el<HTMLButtonElement>(".host-modal .btn-primary")?.click();
		await settle();
	}

	const alert = (): HTMLElement | null => el(".host-modal .save-error[role='alert']");

	it("shows the hub's reason beside Save, keeps the dialog and the edit, and clears it once saved", async () => {
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(refusal("CONFLICT", "Host with this label already exists"))
			.mockResolvedValueOnce(stored("pi-2"));
		const { onSaved, onClose } = mountModal(SSH);
		expect(alert()).toBeNull();
		type("input[placeholder='prod-server']", "pi-2");
		await nextTick();

		await clickSave();

		expect(alert()?.textContent).toBe("Host with this label already exists");
		expect(onSaved).not.toHaveBeenCalled();
		expect(onClose).not.toHaveBeenCalled();
		expect(el<HTMLInputElement>("input[placeholder='prod-server']")?.value).toBe("pi-2");
		expect(el<HTMLButtonElement>(".host-modal .btn-primary")?.disabled).toBe(false);

		await clickSave();

		expect(fetchSpy).toHaveBeenCalledTimes(2);
		expect(alert()).toBeNull();
		expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ id: SSH.id, label: "pi-2" }));
		expect(onClose).toHaveBeenCalled();
	});

	it("says why a host reached through its daemon cannot become Windows (#674)", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
			refusal("DAEMON_CONNECTED", "Use Stop keeping an agent here to stop the connected daemon."),
		);
		const { onClose } = mountModal(SSH);
		useHostsStore().rememberConnectedThroughRemoteDaemon(SSH.id, true);
		const os = Array.from(document.body.querySelectorAll<HTMLSelectElement>("select")).find(
			(select) => Array.from(select.options).some((option) => option.value === "darwin"),
		);
		if (!os) throw new Error("no OS select");
		os.value = "windows";
		os.dispatchEvent(new Event("change"));
		await nextTick();

		await clickSave();

		expect(alert()?.textContent).toBe(
			"Use Stop keeping an agent here to stop the connected daemon.",
		);
		expect(onClose).not.toHaveBeenCalled();
		expect(os.value).toBe("windows");
	});

	it("says so when the hub does not answer", async () => {
		vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new TypeError("Failed to fetch"));
		const { onClose } = mountModal(SSH);

		await clickSave();

		expect(alert()?.textContent).toBe("Could not reach the hub: Failed to fetch");
		expect(onClose).not.toHaveBeenCalled();
	});
});

describe("HostModal open while another window changes the hosts (#783)", () => {
	const OTHER: Host = { ...SSH, id: "01OTHERHOST0000000000000000", label: "pi-2" };

	function type(selector: string, value: string): HTMLInputElement {
		const input = el<HTMLInputElement>(selector);
		if (!input) throw new Error(`no ${selector}`);
		input.value = value;
		input.dispatchEvent(new Event("input"));
		return input;
	}

	it("keeps what was typed, and finds the name taken once another window took it", async () => {
		mountModal(SSH);
		useAuthStore().setToken("token");
		const label = type("input[placeholder='prod-server']", "pi-2");
		const address = type("input[placeholder='192.168.1.100']", "10.0.0.7");
		await nextTick();
		const labelError = () => label.parentElement?.querySelector(".field-error") ?? null;
		const save = () => el<HTMLButtonElement>(".host-modal .btn-primary");
		expect(labelError()).toBeNull();
		expect(save()?.disabled).toBe(false);

		// Another window names a new host pi-2, and the hub says the hosts changed.
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const body = String(input).includes("/api/host-groups")
				? []
				: toSnakeCase([LOCAL, SSH, OTHER]);
			return new Response(JSON.stringify(body), {
				headers: { "Content-Type": "application/json" },
			});
		});
		useHostsStore().hubChanged("hosts");

		await vi.waitFor(() =>
			expect(labelError()?.textContent?.trim()).toBe("Host name already exists"),
		);
		expect(save()?.disabled).toBe(true);
		await useDisplayLanguageStore().choose("fr");
		await nextTick();
		expect(labelError()?.textContent?.trim()).toBe("Ce nom d’hôte existe déjà");
		type("input[placeholder='prod-server']", "pi 2");
		await nextTick();
		expect(labelError()?.textContent?.trim()).toBe(
			"Uniquement des lettres de A à Z, chiffres, points, tirets et tirets bas",
		);
		type("input[placeholder='prod-server']", "pi-2");
		await nextTick();
		expect(label.value).toBe("pi-2");
		expect(address.value).toBe("10.0.0.7");
	});
});

describe("HostModal open while the hub detects the host's OS (#789)", () => {
	/** The host as this window knew it when the dialog opened, and as the hub has it since. */
	const UNDETECTED: Host = { ...SSH, os: null, arch: null };
	const DETECTED: Host = { ...SSH, os: "linux", arch: "arm64" };

	/** The hub: its lists as they are now, and every save it is sent, as sent. */
	function hubWithDetectedOs(): Array<Record<string, unknown>> {
		const saves: Array<Record<string, unknown>> = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			let body: unknown = String(input).includes("/api/host-groups")
				? []
				: toSnakeCase([LOCAL, DETECTED]);
			if (init?.method === "PUT") {
				const sent = JSON.parse(String(init.body)) as Record<string, unknown>;
				saves.push(sent);
				body = { ...(toSnakeCase(DETECTED) as Record<string, unknown>), ...sent };
			}
			return new Response(JSON.stringify(body), {
				headers: { "Content-Type": "application/json" },
			});
		});
		return saves;
	}

	function osSelect(): HTMLSelectElement {
		const select = Array.from(document.body.querySelectorAll<HTMLSelectElement>("select")).find(
			(candidate) => Array.from(candidate.options).some((option) => option.value === "darwin"),
		);
		if (!select) throw new Error("no OS select");
		return select;
	}

	function type(selector: string, value: string): void {
		const input = el<HTMLInputElement>(selector);
		if (!input) throw new Error(`no ${selector}`);
		input.value = value;
		input.dispatchEvent(new Event("input"));
	}

	async function clickSave(): Promise<void> {
		el<HTMLButtonElement>(".host-modal .btn-primary")?.click();
		await settle();
	}

	/** The dialog on the host as this window knows it, its OS not detected yet. */
	function mountUndetected(): ReturnType<typeof mountModal> {
		const mounted = mountModal(UNDETECTED);
		useHostsStore().hosts = [{ ...LOCAL }, { ...UNDETECTED }];
		useAuthStore().setToken("token");
		return mounted;
	}

	/** The hub said the hosts changed, and this window has read them again. */
	async function hubDetectedTheOs(): Promise<void> {
		useHostsStore().hubChanged("hosts");
		await vi.waitFor(() =>
			expect(useHostsStore().hosts.find((host) => host.id === SSH.id)?.os).toBe("linux"),
		);
		await nextTick();
	}

	it("leaves the OS detected meanwhile to the hub when a save did not touch it", async () => {
		const saves = hubWithDetectedOs();
		const { onSaved } = mountUndetected();
		type("input[placeholder='prod-server']", "pi-renamed");
		await nextTick();

		await hubDetectedTheOs();
		await clickSave();

		expect(saves).toEqual([{ label: "pi-renamed" }]);
		expect(onSaved).toHaveBeenCalledWith(
			expect.objectContaining({ label: "pi-renamed", os: "linux", arch: "arm64" }),
		);
	});

	it("shows the OS detected meanwhile, keeping what was typed", async () => {
		hubWithDetectedOs();
		mountUndetected();
		type("input[placeholder='prod-server']", "pi-renamed");
		await nextTick();
		expect(osSelect().value).not.toBe("linux");

		await hubDetectedTheOs();

		expect(osSelect().value).toBe("linux");
		expect(el<HTMLInputElement>("input[placeholder='prod-server']")?.value).toBe("pi-renamed");
	});

	it("keeps an OS the user chose, and sends it, whatever the hub detected meanwhile", async () => {
		const saves = hubWithDetectedOs();
		mountUndetected();
		const os = osSelect();
		os.value = "windows";
		os.dispatchEvent(new Event("change"));
		await nextTick();

		await hubDetectedTheOs();
		expect(osSelect().value).toBe("windows");
		await clickSave();

		expect(saves).toEqual([{ os: "windows" }]);
	});
});

describe("HostModal Default Shell: the host's default launch profile (#802)", () => {
	/** The host once connected: the shells its agent reported, and the one it starts. */
	const DETECTED: Host = {
		...SSH,
		discoveredShells: ["/bin/bash", "/usr/bin/fish"],
		discoveredDefaultShell: "/bin/bash",
	};
	const BASH = { id: "01PROFILEBASH0000000000000", name: "bash", shell: "/bin/bash" };
	const FISH = { id: "01PROFILEFISH0000000000000", name: "fish", shell: "/usr/bin/fish" };

	/**
	 * The host's profile menu as the hub lists it, snake_case as on the wire:
	 * bash marked default for the agent's default shell, or fish as the user's.
	 */
	function menu(userChoseFish = false): unknown[] {
		const [first, second] = userChoseFish ? [FISH, BASH] : [BASH, FISH];
		return [
			{ ...first, override_type: "default", set_by_user: userChoseFish },
			{ ...second, override_type: "pin", set_by_user: false },
		].map((profile) => ({
			mode: "shell",
			elevated: false,
			supported_os: "linux",
			icon_type: "auto",
			sort_order: 0,
			effective_sort: 0,
			created_at: STAMP,
			updated_at: STAMP,
			...profile,
		}));
	}

	const json = (body: unknown): Response =>
		new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });

	/** The hub: the host's profiles, the host as saved, and what the dialog sends it. */
	function hub(listed: unknown[], host: Host = DETECTED) {
		const sent: Array<{ method: string; url: string; body?: unknown }> = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			sent.push({ method, url, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
			if (method === "GET" && url.endsWith("/profiles")) return json(listed);
			if (method === "PUT" && url === `/api/hosts/${host.id}`) return json(toSnakeCase(host));
			return new Response(null, { status: 204 });
		});
		return sent;
	}

	async function openOnTerminal(host: Host): Promise<{ onSaved: ReturnType<typeof vi.fn> }> {
		const { onSaved } = mountModal(host);
		useAuthStore().setToken("token");
		el<HTMLButtonElement>("#tab-terminal")?.click();
		await settle();
		await nextTick();
		return { onSaved };
	}

	function shellSelect(): HTMLSelectElement {
		const select = el<HTMLSelectElement>("#host-default-shell");
		if (!select) throw new Error("no Default Shell choice");
		return select;
	}
	const options = () => Array.from(shellSelect().options).map((o) => o.textContent?.trim());
	const hint = () => shellSelect().closest(".field")?.querySelector(".field-hint")?.textContent;

	async function choose(value: string): Promise<void> {
		shellSelect().value = value;
		shellSelect().dispatchEvent(new Event("change"));
		await nextTick();
	}

	async function clickSave(): Promise<void> {
		el<HTMLButtonElement>(".host-modal .btn-primary")?.click();
		await settle();
	}

	/** What the dialog wrote to the hub, in order. */
	const writes = (sent: ReturnType<typeof hub>) => sent.filter((s) => s.method !== "GET");

	it("offers Automatic, with the shell the host's agent reported, and the host's profiles", async () => {
		hub(menu());
		await openOnTerminal(DETECTED);

		expect(options()).toEqual(["Automatic (/bin/bash)", "bash", "fish"]);
		// The hub's own mark is Automatic: the user chose nothing.
		expect(shellSelect().value).toBe("");
		expect(shellSelect().disabled).toBe(false);
		expect(hint()).toContain("The launch profile a new terminal starts");
	});

	it("shows the profile the user made the host's default", async () => {
		hub(menu(true));
		await openOnTerminal(DETECTED);

		expect(shellSelect().value).toBe(FISH.id);
	});

	it("saves a profile chosen as the host's default, as the user's, through the hosts' profile route", async () => {
		const sent = hub(menu());
		const { onSaved } = await openOnTerminal(DETECTED);

		await choose(FISH.id);
		await clickSave();

		expect(writes(sent).map(({ method, url }) => `${method} ${url}`)).toEqual([
			`PUT /api/hosts/${SSH.id}`,
			`PUT /api/hosts/${SSH.id}/profiles/${FISH.id}`,
		]);
		expect(writes(sent)[0]?.body).not.toHaveProperty("default_shell");
		expect(writes(sent)[1]?.body).toEqual({ override_type: "default" });
		expect(onSaved).toHaveBeenCalled();
	});

	it("saves Automatic by removing the user's default, so the agent's applies again", async () => {
		const sent = hub(menu(true));
		await openOnTerminal(DETECTED);

		await choose("");
		await clickSave();

		expect(writes(sent).map(({ method, url }) => `${method} ${url}`)).toEqual([
			`PUT /api/hosts/${SSH.id}`,
			`DELETE /api/hosts/${SSH.id}/profiles/${FISH.id}`,
		]);
	});

	it("sends nothing of the default left as it was", async () => {
		const sent = hub(menu(true));
		await openOnTerminal(DETECTED);

		await clickSave();

		expect(writes(sent).map(({ method, url }) => `${method} ${url}`)).toEqual([
			`PUT /api/hosts/${SSH.id}`,
		]);
	});

	it("says why the default could not be saved, and stays open", async () => {
		const sent = hub(menu());
		vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			sent.push({ method, url });
			if (method === "GET") return json(menu());
			if (url === `/api/hosts/${SSH.id}`) return json(toSnakeCase(DETECTED));
			return new Response(
				JSON.stringify({ error: { code: "NOT_FOUND", message: "Launch profile not found" } }),
				{ status: 404, headers: { "Content-Type": "application/json" } },
			);
		});
		const { onSaved } = await openOnTerminal(DETECTED);

		await choose(FISH.id);
		await clickSave();

		expect(el(".host-modal .save-error[role='alert']")?.textContent).toBe(
			"Launch profile not found",
		);
		expect(onSaved).not.toHaveBeenCalled();
	});

	it("offers only Automatic for a host that never connected, and says why", async () => {
		hub([], SSH);
		await openOnTerminal(SSH);

		expect(options()).toEqual(["Automatic"]);
		expect(shellSelect().disabled).toBe(true);
		expect(hint()).toBe("Its launch profiles show here once it has connected.");
	});

	it("offers only Automatic for a host being added, and says why", async () => {
		mountModal(null);
		el<HTMLButtonElement>("#tab-terminal")?.click();
		await nextTick();

		expect(options()).toEqual(["Automatic"]);
		expect(hint()).toBe("Its launch profiles show here once it has connected.");
	});

	it("shows what a connection detects while the dialog is open", async () => {
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = String(input);
			if (url.includes("/api/host-groups")) return json([]);
			if (url.endsWith("/profiles")) return json([]);
			return json(toSnakeCase([LOCAL, DETECTED]));
		});
		await openOnTerminal(SSH);
		expect(options()).toEqual(["Automatic"]);

		useHostsStore().hubChanged("hosts");
		await vi.waitFor(() =>
			expect(useHostsStore().hosts.find((host) => host.id === SSH.id)?.discoveredDefaultShell).toBe(
				"/bin/bash",
			),
		);
		await nextTick();

		expect(options()).toEqual(["Automatic (/bin/bash)"]);
	});
});

describe("HostModal reading the hub's SSH config (#734, #757)", () => {
	/** The hub's answers to its SSH config, in turn; anything else it is not asked. */
	function sshConfigAnswers(...answers: Array<Response | Error>) {
		return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			if (!String(input).includes("/api/ssh-config")) throw new Error(`unexpected ${input}`);
			const next = answers.shift();
			if (next === undefined) throw new Error("no more SSH config answers");
			if (next instanceof Error) throw next;
			return next;
		});
	}

	function json(status: number, body: unknown): Response {
		return new Response(JSON.stringify(body), {
			status,
			headers: { "Content-Type": "application/json" },
		});
	}

	async function chooseSshConfig(): Promise<void> {
		const tab = Array.from(document.body.querySelectorAll<HTMLButtonElement>(".source-tab")).find(
			(button) => button.textContent?.includes("From SSH config"),
		);
		if (!tab) throw new Error("no SSH config source");
		tab.click();
		await settle();
		await nextTick();
	}

	const alert = (): HTMLElement | null => el(".ssh-config-error[role='alert']");

	it("says the hub's reason in the dialog, and clears it once a retry reads it", async () => {
		sshConfigAnswers(
			json(500, { error: { code: "INTERNAL", message: "EACCES: permission denied" } }),
			json(200, { entries: [{ name: "pi", hostname: "pi.test" }], has_include: false }),
		);
		const { onClose } = mountModal(null);

		await chooseSshConfig();

		expect(alert()?.textContent?.trim()).toBe("EACCES: permission denied");
		expect(onClose).not.toHaveBeenCalled();

		await chooseSshConfig();

		expect(alert()).toBeNull();
		const options = Array.from(document.body.querySelectorAll<HTMLOptionElement>("option")).map(
			(option) => option.value,
		);
		expect(options).toContain("pi");
	});

	it("says so when the hub does not answer, with no unhandled rejection", async () => {
		sshConfigAnswers(new TypeError("Failed to fetch"));
		mountModal(null);

		await chooseSshConfig();

		expect(alert()?.textContent?.trim()).toBe("Could not reach the hub: Failed to fetch");
	});

	it("reads its snake_case entries: git hosts left out, the chosen one's key path filled in (#757)", async () => {
		const entry = (name: string, fields: Record<string, unknown>) => ({
			name,
			hostname: `${name}.test`,
			port: 22,
			user: null,
			identity_file: null,
			proxy_jump: null,
			is_git_host: false,
			...fields,
		});
		sshConfigAnswers(
			json(200, {
				entries: [
					entry("pi", { identity_file: "~/.ssh/id_pi" }),
					entry("github", { hostname: "github.com", user: "git", is_git_host: true }),
				],
				has_include: false,
			}),
		);
		mountModal(null);

		await chooseSshConfig();

		const select = Array.from(document.body.querySelectorAll<HTMLSelectElement>("select")).find(
			(candidate) => Array.from(candidate.options).some((option) => option.value === "pi"),
		);
		if (!select) throw new Error("no SSH host select");
		expect(Array.from(select.options).map((option) => option.value)).toEqual(["", "pi"]);

		select.value = "pi";
		select.dispatchEvent(new Event("change"));
		await nextTick();

		expect(el<HTMLInputElement>("input[placeholder='~/.ssh/id_ed25519']")?.value).toBe(
			"~/.ssh/id_pi",
		);
	});

	describe("the sign-in method a chosen entry brings, as the import stores it (#1009)", () => {
		const entries = {
			entries: [
				{ name: "keyed", hostname: "keyed.test", identity_file: "~/.ssh/id_keyed" },
				{ name: "plain", hostname: "plain.test", identity_file: null },
			],
			has_include: false,
		};

		const authSelect = (): HTMLSelectElement => {
			const select = Array.from(document.body.querySelectorAll<HTMLSelectElement>("select")).find(
				(candidate) => Array.from(candidate.options).some((option) => option.value === "agent"),
			);
			if (!select) throw new Error("no Auth Method select");
			return select;
		};

		async function pick(name: string): Promise<void> {
			const select = Array.from(document.body.querySelectorAll<HTMLSelectElement>("select")).find(
				(candidate) => Array.from(candidate.options).some((option) => option.value === name),
			);
			if (!select) throw new Error("no SSH host select");
			select.value = name;
			select.dispatchEvent(new Event("change"));
			await nextTick();
		}

		async function chooseAuth(method: string): Promise<void> {
			const select = authSelect();
			select.value = method;
			select.dispatchEvent(new Event("change"));
			await nextTick();
		}

		const keyPathInput = (): HTMLInputElement | null =>
			el<HTMLInputElement>("input[placeholder='~/.ssh/id_ed25519']");
		const addButton = (): HTMLButtonElement | null =>
			Array.from(document.body.querySelectorAll<HTMLButtonElement>("button.btn-primary")).find(
				(button) => button.textContent?.trim() === "Add Host",
			) ?? null;

		it("selects the agent for an entry naming no IdentityFile, and the host can be added", async () => {
			sshConfigAnswers(json(200, entries));
			mountModal(null);
			await chooseSshConfig();

			await pick("plain");

			expect(authSelect().value).toBe("agent");
			expect(keyPathInput()).toBeNull();
			expect(addButton()?.disabled).toBe(false);
		});

		it("replaces a method chosen by hand with the entry's: password becomes the agent", async () => {
			sshConfigAnswers(json(200, entries));
			mountModal(null);
			await chooseSshConfig();
			await chooseAuth("password");

			await pick("plain");

			expect(authSelect().value).toBe("agent");
		});

		it("replaces a method chosen by hand with the entry's: the agent becomes its key", async () => {
			sshConfigAnswers(json(200, entries));
			mountModal(null);
			await chooseSshConfig();
			await chooseAuth("agent");

			await pick("keyed");

			expect(authSelect().value).toBe("key");
			expect(keyPathInput()?.value).toBe("~/.ssh/id_keyed");
		});

		it("drops the previous entry's key when the next one names none", async () => {
			sshConfigAnswers(json(200, entries));
			mountModal(null);
			await chooseSshConfig();
			await pick("keyed");

			await pick("plain");

			expect(authSelect().value).toBe("agent");
			await chooseAuth("key");
			expect(keyPathInput()?.value).toBe("");
		});
	});

	// The hint says the jump as Test Connection and Add Host send it: a saved
	// host's id, or a spec the agent signs in to (#1040, #1042).
	describe("the hint under a picked entry's jump (#1040, #1042)", () => {
		const GW: Host = {
			...SSH,
			id: "01GWBASTION000000000000000",
			label: "gw-label",
			sshHost: "gateway.example",
			sshConfigHost: "gw",
			sshUser: "base",
			sshPort: 22,
		};

		const proxyInput = (): HTMLInputElement => {
			const input = el<HTMLInputElement>("input[list='host-proxy-options']");
			if (!input) throw new Error("no Jump host field");
			return input;
		};
		const hint = (): string | undefined =>
			proxyInput().parentElement?.querySelector(".field-hint")?.textContent?.trim();

		async function pickTarget(proxyJump: string, hosts: Host[] = [GW]): Promise<void> {
			sshConfigAnswers(
				json(200, {
					entries: [{ name: "target", hostname: "target.example", proxy_jump: proxyJump }],
					has_include: false,
				}),
			);
			mountModal(null);
			useHostsStore().hosts = [{ ...LOCAL }, { ...SSH }, ...hosts];
			await chooseSshConfig();
			const select = Array.from(document.body.querySelectorAll<HTMLSelectElement>("select")).find(
				(candidate) => Array.from(candidate.options).some((option) => option.value === "target"),
			);
			if (!select) throw new Error("no SSH host select");
			select.value = "target";
			select.dispatchEvent(new Event("change"));
			await nextTick();
		}

		it("names the saved bastion a picked ProxyJump links to", async () => {
			await pickTarget("gw");

			expect(proxyInput().value).toBe(GW.id);
			expect(hint()).toBe("Through gw-label, which brings its own key and sign-in.");
		});

		it("localizes an open host form while preserving its saved ProxyJump and example syntax", async () => {
			await pickTarget("relay@gw:2200", [{ ...GW, label: "gw<{user}>" }]);
			const modal = el('[role="dialog"]');
			expect(modal?.querySelector("h2")?.textContent).toBe("Add Host");

			await useDisplayLanguageStore().choose("ja");
			await nextTick();

			expect(el('[role="dialog"]')).toBe(modal);
			expect(modal?.querySelector("h2")?.textContent).toBe("ホストを追加");
			expect(proxyInput().value).toBe(GW.id);
			expect(proxyInput().placeholder).toBe("直接接続、またはホストか user@bastion:port");
			expect(hint()).toBe(
				"relay として gw<{user}> のポート 2200 を経由し、その踏み台ホストの鍵と認証設定を使用します。",
			);
		});

		it.each([
			["relay@gw", "Through gw-label as relay, which brings its own key and sign-in."],
			["gw:2200", "Through gw-label on port 2200, which brings its own key and sign-in."],
			[
				"relay@gw:2200",
				"Through gw-label as relay on port 2200, which brings its own key and sign-in.",
			],
		])(
			"names the user and port a picked ProxyJump %s reaches the saved bastion with (#1047)",
			async (proxyJump, expected) => {
				await pickTarget(proxyJump);

				expect(proxyInput().value).toBe(GW.id);
				expect(hint()).toBe(expected);
			},
		);

		it("does not take a saved host's alias in another case for it, as ssh does not", async () => {
			await pickTarget("GW");

			expect(proxyInput().value).toBe("GW");
			expect(hint()).toBe(
				"Through GW, using your SSH agent. Add it as a host to give it a key of its own.",
			);
		});

		it("says a kept ProxyJump does not use the saved bastion's sign-in when two hosts carry the alias", async () => {
			await pickTarget("relay@gw", [
				GW,
				{ ...GW, id: "01GWSECOND0000000000000000", label: "gw-second" },
			]);

			expect(proxyInput().value).toBe("relay@gw");
			expect(hint()).toBe("Through relay@gw, using your SSH agent, not a saved host's sign-in.");
		});

		it("says a chosen jump host is no longer saved", async () => {
			await pickTarget("gw");

			useHostsStore().hosts = [{ ...LOCAL }, { ...SSH }];
			await nextTick();

			expect(proxyInput().value).toBe(GW.id);
			expect(hint()).toBe("The host chosen as the jump is no longer saved.");
		});

		it("describes a jump typed as a spec as a spec", async () => {
			mountModal(null);
			const input = proxyInput();
			input.value = GW.id;
			input.dispatchEvent(new Event("input"));
			await nextTick();

			useHostsStore().hosts = [{ ...LOCAL }, { ...SSH }, GW];
			await nextTick();

			expect(hint()).toBe(
				`Through ${GW.id}, using your SSH agent. Add it as a host to give it a key of its own.`,
			);
		});
	});
});

describe("live daemon edit guard", () => {
	it.each([true, false])(
		"disables the daemon select only for a daemon connection: %s",
		async (connected) => {
			mountModal(SSH);
			useHostsStore().rememberConnectedThroughRemoteDaemon(SSH.id, connected);
			await nextTick();
			const select = Array.from(document.body.querySelectorAll("select")).find((candidate) =>
				Array.from(candidate.options).some((option) => option.value === "yes"),
			);
			expect(select).toBeDefined();
			expect(select?.disabled).toBe(connected);
			expect(
				document.body.textContent?.includes(
					"To stop it, use Stop keeping an agent here in the host menu.",
				),
			).toBe(connected);
		},
	);
});

describe("HostModal Port field (#901)", () => {
	const PORT_ERROR = "Port must be a number from 1 to 65535, in digits only";
	const ON_2222: Host = { ...SSH, sshPort: 2222 };

	function input(selector: string): HTMLInputElement {
		const found = el<HTMLInputElement>(selector);
		if (!found) throw new Error(`no ${selector}`);
		return found;
	}

	function portInput(): HTMLInputElement {
		return input("#panel-connection input[placeholder='22']");
	}

	function type(target: HTMLInputElement, value: string): void {
		target.value = value;
		target.dispatchEvent(new Event("input"));
	}

	function saveButton(): HTMLButtonElement | null {
		return el<HTMLButtonElement>(".host-modal .btn-primary");
	}

	function testButton(): HTMLButtonElement | null {
		return el<HTMLButtonElement>("#panel-connection .btn-test");
	}

	async function open(dialog: "Edit Host on 2222" | "New Host"): Promise<void> {
		if (dialog === "Edit Host on 2222") {
			mountModal(ON_2222);
			useHostsStore().hosts = [{ ...LOCAL }, { ...ON_2222 }];
		} else {
			mountModal(null);
			type(input("input[placeholder='prod-server']"), "web");
			type(input("#panel-connection input[placeholder='192.168.1.100']"), "10.0.0.5");
			const auth = Array.from(document.body.querySelectorAll<HTMLSelectElement>("select")).find(
				(candidate) => Array.from(candidate.options).some((option) => option.value === "password"),
			);
			if (!auth) throw new Error("no auth select");
			auth.value = "agent";
			auth.dispatchEvent(new Event("change"));
		}
		await nextTick();
	}

	// Mutation: bind the field to the port number again, and Vue writes the
	// stored port (or nothing, on New Host) back over what was typed.
	it.each([
		["Edit Host on 2222", "0"],
		["Edit Host on 2222", "1e"],
		["New Host", "0"],
		["New Host", "1e"],
	] as const)(
		"on %s, keeps %j as typed, says why, and allows neither Save nor Test Connection",
		async (dialog, text) => {
			await open(dialog);
			expect(saveButton()?.disabled).toBe(false);
			expect(testButton()?.disabled).toBe(false);
			expect(el("#tab-connection .tab-error-dot")).toBeNull();

			type(portInput(), text);
			await nextTick();

			expect(portInput().value).toBe(text);
			expect(el("#panel-connection")?.textContent).toContain(PORT_ERROR);
			expect(el("#tab-connection .tab-error-dot")).not.toBeNull();
			expect(saveButton()?.disabled).toBe(true);
			expect(testButton()?.disabled).toBe(true);
		},
	);

	/** The hub: every save it is sent, answered with the host as saved. */
	function hubRecordingSaves(): Array<Record<string, unknown>> {
		const saves: Array<Record<string, unknown>> = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
			const sent = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
			saves.push(sent);
			return new Response(
				JSON.stringify({ ...(toSnakeCase(ON_2222) as Record<string, unknown>), ...sent }),
				{ headers: { "Content-Type": "application/json" } },
			);
		});
		return saves;
	}

	// Mutation: let the field write its text alone, and the port saved stays
	// 2222 whatever was typed (round 4 of the spec's review).
	it.each([
		["2200", { ssh_port: 2200 }],
		["", { ssh_port: null }],
	] as const)("saves the port typed, %j, as %j", async (text, body) => {
		const saves = hubRecordingSaves();
		useAuthStore().setToken("token");
		await open("Edit Host on 2222");

		type(portInput(), text);
		await nextTick();
		expect(saveButton()?.disabled).toBe(false);
		saveButton()?.click();
		await settle();

		expect(saves).toEqual([body]);
	});

	it("shows the port the hub changed meanwhile, in a field left alone", async () => {
		await open("Edit Host on 2222");

		useHostsStore().hosts = [{ ...LOCAL }, { ...ON_2222, sshPort: 2200 }];
		await nextTick();

		expect(portInput().value).toBe("2200");
	});

	// Mutation: compare the field's text with the stored port's, and `02222`
	// counts as a change: a save then writes 2222 back over the hub's 2200.
	it("shows the port the hub changed meanwhile, in a field naming the stored one in other digits", async () => {
		await open("Edit Host on 2222");
		type(portInput(), "02222");
		await nextTick();

		useHostsStore().hosts = [{ ...LOCAL }, { ...ON_2222, sshPort: 2200 }];
		await nextTick();

		expect(portInput().value).toBe("2200");
	});

	// Mutation: compare the port number, which an invalid entry leaves as it
	// was, and the hub's port replaces what was typed.
	it("keeps an invalid entry, and its error, when the hub changes the port meanwhile", async () => {
		await open("Edit Host on 2222");
		type(portInput(), "0");
		await nextTick();

		useHostsStore().hosts = [{ ...LOCAL }, { ...ON_2222, sshPort: 2200 }];
		await nextTick();

		expect(portInput().value).toBe("0");
		expect(el("#panel-connection")?.textContent).toContain(PORT_ERROR);
		expect(saveButton()?.disabled).toBe(true);
	});

	// The connection timeout is a field of the same kind (#1034): text, digits
	// only, 20 to 120 seconds, empty for the default.
	const TIMEOUT_ERROR = "Enter a whole number of seconds from 20 to 120";
	function timeoutInput(): HTMLInputElement {
		return input("#host-connect-timeout");
	}

	it("adds a host with a connection timeout (#1034)", async () => {
		const saves = hubRecordingSaves();
		useAuthStore().setToken("token");
		await open("New Host");
		type(timeoutInput(), "45");
		await nextTick();
		saveButton()?.click();
		await settle();
		expect(saves[0]).toHaveProperty("connect_timeout_seconds", 45);
	});

	it("adds a host without one when the field is left empty (#1034)", async () => {
		const saves = hubRecordingSaves();
		useAuthStore().setToken("token");
		await open("New Host");
		saveButton()?.click();
		await settle();
		expect(saves[0]).not.toHaveProperty("connect_timeout_seconds");
	});

	it("edits the connection timeout (#1034)", async () => {
		const ON_60: Host = { ...ON_2222, connectTimeoutSeconds: 60 };
		const saves = hubRecordingSaves();
		useAuthStore().setToken("token");
		mountModal(ON_60);
		useHostsStore().hosts = [{ ...LOCAL }, { ...ON_60 }];
		await nextTick();
		expect(timeoutInput().value).toBe("60");

		for (const text of ["19", "30.5"]) {
			type(timeoutInput(), text);
			await nextTick();
			expect(el("#panel-connection")?.textContent).toContain(TIMEOUT_ERROR);
			expect(saveButton()?.disabled).toBe(true);
			expect(testButton()?.disabled).toBe(true);
		}

		type(timeoutInput(), "90");
		await nextTick();
		expect(saveButton()?.disabled).toBe(false);
		saveButton()?.click();
		await settle();
		expect(saves).toEqual([{ connect_timeout_seconds: 90 }]);
	});

	it("clears the connection timeout when the field is emptied (#1034)", async () => {
		const ON_60: Host = { ...ON_2222, connectTimeoutSeconds: 60 };
		const saves = hubRecordingSaves();
		useAuthStore().setToken("token");
		mountModal(ON_60);
		useHostsStore().hosts = [{ ...LOCAL }, { ...ON_60 }];
		await nextTick();
		type(timeoutInput(), "");
		await nextTick();
		saveButton()?.click();
		await settle();
		expect(saves).toEqual([{ connect_timeout_seconds: null }]);
	});
});

/** The buttons of the row under the form, in order, with their kind. */
const row = (): string[][] =>
	[...document.body.querySelectorAll(".dialog-frame__buttons .app-button")].map((button) => [
		button.textContent?.trim() ?? "",
		/app-button--(main|ordinary|quiet|danger)/.exec(button.className)?.[1] ?? "",
	]);

it.each([
	["Save", SSH],
	["Add Host", null],
])("HostModal ends with Cancel, then its one main button, %s", (label, host) => {
	mountModal(host);
	expect(row()).toEqual([
		["Cancel", "ordinary"],
		[label, "main"],
	]);
	expect(document.body.querySelectorAll(".host-modal .app-button--main")).toHaveLength(1);
});

// The preview says what saving the form now would give (#1378).
describe("HostModal's preview of the banner", () => {
	async function type(selector: string, value: string): Promise<void> {
		const field = el<HTMLInputElement>(selector);
		if (field === null) throw new Error(`no ${selector}`);
		field.value = value;
		field.dispatchEvent(new Event("input", { bubbles: true }));
		await nextTick();
	}
	async function press(selector: string): Promise<void> {
		const button = el<HTMLButtonElement>(selector);
		if (button === null) throw new Error(`no ${selector}`);
		button.click();
		await nextTick();
	}
	const banner = () => el(".tint-preview .environment-banner")?.textContent?.trim();
	const withBanner = (host: Host, text: string): Host => ({
		...host,
		profileJson: JSON.stringify({
			visualProfile: {
				preset: "custom",
				banner: { enabled: true, text, bgColor: "#e06c75", textColor: "#ffffff" },
				border: { style: "none", color: "" },
				tint: { enabled: false, color: "#e06c75", opacity: 0 },
			},
		}),
	});
	const GROUP = {
		id: "01GROUP0000000000000000000",
		name: "Production",
		sortOrder: 0,
		createdAt: STAMP,
		updatedAt: STAMP,
	};

	it("keeps the case typed, and says the name in the form", async () => {
		mountModal(withBanner({ ...SSH, label: "Web-01" }, "Prod – {host}"));
		await nextTick();
		expect(banner()).toBe("Prod – Web-01");
		await type("#host-name", " Web-02 ");
		expect(banner()).toBe("Prod – Web-02");
	});

	it("follows the user and the address typed, empty ones counting as none", async () => {
		mountModal(withBanner(SSH, "{user}@{ip} {group}"));
		await nextTick();
		expect(banner()).toBe("@192.168.1.20 {group}");
		await type("#host-user", "deploy");
		expect(banner()).toBe("deploy@192.168.1.20 {group}");
		await type("#host-address", "10.0.0.8");
		expect(banner()).toBe("deploy@10.0.0.8 {group}");
		await type("#host-address", "");
		expect(banner()).toBe("deploy@localhost {group}");
	});

	it("drops the user a host had once its field is emptied", async () => {
		mountModal(withBanner({ ...SSH, sshUser: "deploy" }, "{user}@{ip}"));
		await nextTick();
		expect(banner()).toBe("deploy@192.168.1.20");
		await type("#host-user", "");
		expect(banner()).toBe("@192.168.1.20");
	});

	it("shows the colour of the name as it will be saved, without the spaces around it", async () => {
		mountModal();
		await type("#host-name", "Web-01");
		const colour = () => el<HTMLElement>(".preview-badge")?.style.background;
		const saved = colour();
		await type("#host-name", " Web-01 ");
		expect(saved).toBeTruthy();
		expect(colour()).toBe(saved);
	});

	it("reads localhost and {group} for a new host with no address and no group", async () => {
		mountModal();
		await press("#tab-appearance");
		const show = el<HTMLInputElement>('.visual-profile-settings input[type="checkbox"]');
		if (show === null) throw new Error("no banner choice");
		show.checked = true;
		show.dispatchEvent(new Event("change"));
		await nextTick();
		await type("#banner-text", "{user}@{ip} {group}");
		expect(banner()).toBe("@localhost {group}");
		await type("#host-user", "deploy");
		expect(banner()).toBe("deploy@localhost {group}");
	});

	it("says the new group's name once typed, and the group chosen until then and after Cancel", async () => {
		mountModal(withBanner({ ...SSH, hostGroupId: GROUP.id }, "{group}"));
		useHostsStore().hostGroups = [GROUP, { ...GROUP, id: "other", name: "Staging" }];
		await nextTick();
		expect(banner()).toBe("Production");
		await press(".new-group");
		expect(banner()).toBe("Production");
		await type("#host-group", "   ");
		expect(banner()).toBe("Production");
		await type("#host-group", " Europe ");
		expect(banner()).toBe("Europe");
		await press(".new-group-cancel");
		expect(banner()).toBe("Production");
		const group = el<HTMLSelectElement>("#host-group");
		if (group === null) throw new Error("no group list");
		group.value = "other";
		group.dispatchEvent(new Event("change"));
		await nextTick();
		expect(banner()).toBe("Staging");
	});

	it("shows a text holding tags as typed", async () => {
		mountModal(withBanner(SSH, "<b>{host}</b>"));
		await nextTick();
		expect(banner()).toBe("<b>pi</b>");
		expect(el(".tint-preview b")).toBeNull();
	});
});
