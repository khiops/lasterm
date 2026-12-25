/**
 * The Files part's browser (#836): where it opens, following the terminal's directory (#834)
 * and pausing on any move, "Go there", the fallback folder the hub opens it at when the
 * directory is unknown, hidden files from the settings, the list's keys, and the new folder
 * that only the writer may create.
 */
import { DEFAULT_LAYOUT_CONFIG, type ProtocolMessage } from "@lasterm/shared";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { type App, createApp, h, nextTick, reactive } from "vue";
import type { IWsClient } from "../../services/ws-client.js";
import { useAuthStore } from "../../stores/auth.js";
import { useChannelsStore } from "../../stores/channels.js";
import { useConfigStore } from "../../stores/config.js";
import { useDisplayLanguageStore } from "../../stores/display-language.js";
import { useFilesPanelStore } from "../../stores/files-panel.js";
import { useHostsStore } from "../../stores/hosts.js";
import { useToastStore } from "../../stores/toast.js";
import { useTransfersStore } from "../../stores/transfers.js";
import { useWriteLockStore } from "../../stores/writelock.js";
import type { DownloadsEngine } from "../../utils/desktop-downloads.js";
import type { FileEntryView } from "../../utils/files-panel.js";
import type { FileListingView, FilesAnswer, FolderTree } from "../../utils/host-files.js";
import type { UploadItemView } from "../../utils/transfers-view.js";
import FilesBrowser from "./FilesBrowser.vue";

const mocks = vi.hoisted(() => ({
	listHostFiles:
		vi.fn<
			(
				channelId: string,
				path: string | undefined,
				hidden: boolean,
			) => Promise<FilesAnswer<FileListingView>>
		>(),
	readHostTree:
		vi.fn<
			(hostId: string, path: string, signal: AbortSignal) => Promise<FilesAnswer<FolderTree>>
		>(),
	start: vi.fn<DownloadsEngine["start"]>(),
	chooseFile: vi.fn<DownloadsEngine["chooseFile"]>(),
	createHostFolder:
		vi.fn<(channelId: string, path: string) => Promise<FilesAnswer<{ path: string }>>>(),
	hubFetch: vi.fn<(input: string | URL, init?: RequestInit) => Promise<Response>>(),
	tauri: false,
}));

vi.mock("../../utils/hub-fetch.js", () => ({ hubFetch: mocks.hubFetch }));
vi.mock("../../utils/tauri-runtime.js", () => ({ isTauriRuntime: () => mocks.tauri }));
vi.mock("../../utils/hub-url.js", () => ({ hubBaseUrl: () => "https://127.0.0.1:4100" }));

vi.mock("../../utils/host-files.js", () => ({
	listHostFiles: mocks.listHostFiles,
	createHostFolder: mocks.createHostFolder,
	readHostTree: mocks.readHostTree,
	HUB_UNREACHABLE: "HUB_UNREACHABLE",
}));

vi.mock("../../utils/desktop-downloads.js", async (original) => {
	const { ShellDownloads } = await import("../../utils/desktop-downloads.fixture.js");
	return {
		...(await original<object>()),
		downloadsEngine: () =>
			Object.assign(new ShellDownloads(), {
				start: mocks.start,
				chooseFile: mocks.chooseFile,
			}),
	};
});

const A = "01ARZ3NDEKTSV4RRFFQ69G5FAA";

const folder = (name: string): FileEntryView => ({
	name,
	kind: "directory",
	size: null,
	mtime: null,
	mode: null,
	attributes: null,
	owner: null,
	group: null,
});
const file = (name: string): FileEntryView => ({
	name,
	kind: "file",
	size: 10,
	mtime: null,
	mode: null,
	attributes: null,
	owner: null,
	group: null,
});

const link = (name: string): FileEntryView => ({
	...file(name),
	kind: "symlink",
	size: null,
	linkTarget: "/x",
	linkKind: "file",
});

/** The host's folders, as the hub would list them. */
const TREE: Record<string, FileEntryView[]> = {
	"/home/pi": [folder("logs"), folder("src"), file("notes.md")],
	"/home/pi/src": [folder("lasterm"), file("todo.txt")],
	"/home/pi/src/lasterm": [file("Cargo.toml")],
	"/home/pi/logs": [],
	"/home": [folder("pi")],
	"/srv/app": [file("README.md"), file("main.rs")],
	"/copied": [file("makefile")],
	"/srv/drop": [file("in.txt")],
};

function listing(path: string | undefined): FilesAnswer<FileListingView> {
	if (path === undefined) {
		return {
			ok: true,
			value: {
				path: "/srv/drop",
				entries: TREE["/srv/drop"] ?? [],
				truncated: 0,
				start: "fallback",
			},
		};
	}
	const entries = TREE[path];
	if (entries === undefined)
		return {
			ok: false,
			code: "NOT_FOUND",
			message: "The folder could not be listed: it does not exist",
		};
	return { ok: true, value: { path, entries, truncated: 0 } };
}

let app: App | null = null;
let root: HTMLElement;
let sent: ProtocolMessage[];

interface Mounted {
	/** A change to one is drawn, as the panel's own state is. */
	props: Record<string, unknown>;
}

function mountBrowser(overrides: Record<string, unknown> = {}): Mounted {
	const props = reactive<Record<string, unknown>>({
		channelId: A,
		hostId: "H",
		hostLabel: "raspberrypi",
		hostOs: "linux",
		writer: true,
		followByDefault: true,
		showHidden: false,
		sftpUnavailable: false,
		agentUpdatable: true,
		shell: "bash",
		tint: null,
		...overrides,
	});
	root = document.createElement("div");
	document.body.appendChild(root);
	app = createApp({ render: () => h(FilesBrowser, props as never) });
	app.mount(root);
	return { props };
}

async function settle(): Promise<void> {
	for (let i = 0; i < 6; i++) {
		await Promise.resolve();
		await nextTick();
	}
}

const lastListed = (): unknown[] => mocks.listHostFiles.mock.calls.at(-1) ?? [];
const rows = (): string[] =>
	[...root.querySelectorAll(".files-row .files-row__name")].map((el) => el.textContent ?? "");
const status = (): string =>
	[...root.querySelectorAll(".files-status__line")]
		.map((el) => (el.textContent ?? "").replace(/\s+/g, " ").trim())
		.join(" | ");
const followToggle = (): HTMLButtonElement =>
	root.querySelector<HTMLButtonElement>(".files-follow") as HTMLButtonElement;
const rowEl = (name: string): HTMLElement =>
	[...root.querySelectorAll<HTMLElement>(".files-row")].find(
		(row) => row.querySelector(".files-row__name")?.textContent === name,
	) as HTMLElement;

const uploadButton = (): HTMLButtonElement =>
	root.querySelector<HTMLButtonElement>("[data-files-upload]") as HTMLButtonElement;
const newFolderButton = (): HTMLButtonElement =>
	root.querySelector<HTMLButtonElement>('button[aria-label="New folder"]') as HTMLButtonElement;
/** The menus are drawn over the whole window, not inside the panel. */
const openMenus = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('[role="menu"]')];
const menu = (): HTMLElement | null => openMenus()[0] ?? null;
const entries = (role = "menuitem"): HTMLElement[] => [
	...document.querySelectorAll<HTMLElement>(`[role="menu"] [role="${role}"]`),
];

function key(target: Element, k: string, init: KeyboardEventInit = {}): void {
	target.dispatchEvent(
		new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init }),
	);
}

/** The hub as the transfers see it: what they send it, and what it says to them. */
function hub(): { wire: ProtocolMessage[]; hear: (msg: ProtocolMessage) => void } {
	const wire: ProtocolMessage[] = [];
	const listeners = new Map<string, (msg: ProtocolMessage) => void>();
	useTransfersStore().registerHandlers({
		send: (msg: ProtocolMessage) => wire.push(msg),
		on: (type: string, listener: (msg: ProtocolMessage) => void) => {
			listeners.set(type, listener);
			return () => undefined;
		},
		onConnect: () => () => undefined,
		onDisconnect: () => () => undefined,
		isConnected: true,
	} as unknown as IWsClient);
	return { wire, hear: (msg) => listeners.get(msg.type)?.(msg) };
}

beforeEach(() => {
	localStorage.clear();
	setActivePinia(createPinia());
	mocks.listHostFiles.mockReset();
	mocks.listHostFiles.mockImplementation(async (_channel: string, path: string | undefined) =>
		listing(path),
	);
	mocks.createHostFolder.mockReset();
	mocks.readHostTree.mockReset();
	mocks.start.mockReset().mockResolvedValue();
	mocks.chooseFile.mockReset().mockResolvedValue(null);
	sent = [];
	useWriteLockStore().setWsClient({
		send: (msg: ProtocolMessage) => sent.push(msg),
	} as unknown as IWsClient);
});

afterEach(() => {
	app?.unmount();
	app = null;
	root?.remove();
});

describe("where the panel opens", () => {
	// Without a live directory (#834 not there, or not said yet), the hub opens it at the host's
	// fallback folder, expanded there, else at the home (#836's fallback, hub side).
	it("asks the hub for its opening folder when the terminal's directory is unknown, and says why", async () => {
		mountBrowser();
		await settle();
		expect(lastListed()).toEqual([A, undefined, false]);
		expect(rows()).toEqual(["in.txt"]);
		expect(status()).toContain(
			"Update the agent on raspberrypi (host menu › Update agent) to follow this terminal's directory",
		);
		expect(status()).toContain("Showing the folder set for unknown directories");
		// An agent that never said a directory: Follow is disabled and does not read Following.
		expect(followToggle().disabled).toBe(true);
		expect(followToggle().getAttribute("aria-pressed")).toBe("false");
		expect(followToggle().textContent?.trim()).toBe("Follow");
	});

	it("does not point to Update agent where the host's menu offers none", async () => {
		mountBrowser({ agentUpdatable: false });
		await settle();
		expect(status()).toContain("This terminal's directory is not known");
		expect(status()).not.toContain("Update agent");
	});

	it("says why a fallback folder the hub could not open was not used", async () => {
		mocks.listHostFiles.mockResolvedValueOnce({
			ok: true,
			value: {
				path: "/home/pi",
				entries: TREE["/home/pi"] ?? [],
				truncated: 0,
				start: "home",
				fallbackProblem: "The fallback folder /nope cannot be opened: it does not exist",
			},
		});
		mountBrowser();
		await settle();
		expect(status()).toContain("Showing the home folder");
		expect(status()).toContain("The fallback folder /nope cannot be opened: it does not exist");
		// An older hub gives its sentence alone: said as it is, in any language.
		await useDisplayLanguageStore().choose("fr");
		await nextTick();
		expect(status()).toContain("The fallback folder /nope cannot be opened: it does not exist");
	});

	it("says why in the display language, from the reason the hub gives beside its sentence", async () => {
		mocks.listHostFiles.mockResolvedValueOnce({
			ok: true,
			value: {
				path: "/home/pi",
				entries: TREE["/home/pi"] ?? [],
				truncated: 0,
				start: "home",
				fallbackProblem: "The fallback folder /nope cannot be opened: it does not exist",
				fallbackError: { path: "/nope", code: "NOT_FOUND" },
			},
		});
		mountBrowser({ agentUpdatable: false });
		await settle();
		expect(status()).toContain("The fallback folder /nope cannot be opened: it does not exist");
		await useDisplayLanguageStore().choose("fr");
		await nextTick();
		expect(status()).toBe(
			"Le dossier de ce terminal n’est pas connu | Affiche le dossier personnel | Impossible d’ouvrir le dossier d’envoi /nope : il n’existe pas",
		);
	});

	it("keeps the hub's detail of a fallback path the host cannot use", async () => {
		mocks.listHostFiles.mockResolvedValueOnce({
			ok: true,
			value: {
				path: "/home/pi",
				entries: TREE["/home/pi"] ?? [],
				truncated: 0,
				start: "home",
				fallbackProblem: "The fallback folder ~/x cannot be opened: it is not absolute",
				fallbackError: { path: "~/x", code: "UNSUPPORTED_PATH", detail: "it is not absolute" },
			},
		});
		mountBrowser();
		await useDisplayLanguageStore().choose("fr");
		await settle();
		expect(status()).toContain(
			"Impossible d’ouvrir le dossier d’envoi ~/x : ce chemin n’est pas utilisable sur l’hôte : it is not absolute",
		);
	});

	it("lists hidden files when the settings say so", async () => {
		mountBrowser({ showHidden: true });
		await settle();
		expect(lastListed()).toEqual([A, undefined, true]);
	});
});

describe("following the terminal's directory", () => {
	it("opens at the terminal's directory and follows each cd", async () => {
		useFilesPanelStore().takeCwd({
			channelId: A,
			cwd: "/home/pi/src",
			source: "process",
			atPrompt: true,
		});
		mountBrowser();
		await settle();
		expect(lastListed()).toEqual([A, "/home/pi/src", false]);
		expect(rows()).toEqual(["lasterm", "todo.txt"]);
		expect(status()).toBe("Following the terminal");
		useFilesPanelStore().takeCwd({ channelId: A, cwd: "/home/pi/logs", source: "process" });
		await settle();
		expect(lastListed()).toEqual([A, "/home/pi/logs", false]);
		expect(root.querySelector(".files-note")?.textContent).toContain("This folder is empty.");
	});

	it("pauses on any move, says where the terminal is, and goes there again", async () => {
		const store = useFilesPanelStore();
		store.takeCwd({ channelId: A, cwd: "/home/pi/src", source: "process" });
		mountBrowser();
		await settle();
		// Opening a folder pauses following.
		key(rowEl("lasterm"), "Enter");
		await settle();
		expect(lastListed()).toEqual([A, "/home/pi/src/lasterm", false]);
		expect(followToggle().getAttribute("aria-pressed")).toBe("false");
		expect(status()).toBe("Terminal is in /home/pi/src Go there");
		// A cd meanwhile moves the line, not the folder shown.
		store.takeCwd({ channelId: A, cwd: "/home/pi", source: "process" });
		await settle();
		expect(lastListed()).toEqual([A, "/home/pi/src/lasterm", false]);
		expect(status()).toBe("Terminal is in /home/pi Go there");
		await useDisplayLanguageStore().choose("fr");
		await nextTick();
		expect(status()).toBe("Le terminal est dans /home/pi Y aller");
		// "Go there" follows again.
		root.querySelector<HTMLButtonElement>(".files-status button")?.click();
		await settle();
		expect(lastListed()).toEqual([A, "/home/pi", false]);
		expect(followToggle().getAttribute("aria-pressed")).toBe("true");
	});

	it("pauses and resumes with the toggle, and remembers the folder for the terminal", async () => {
		const store = useFilesPanelStore();
		store.takeCwd({ channelId: A, cwd: "/home/pi/src", source: "process" });
		mountBrowser();
		await settle();
		followToggle().click();
		await settle();
		expect(store.terminalFiles(A, true)).toEqual({ following: false, path: "/home/pi/src" });
		expect(followToggle().textContent?.trim()).toBe("Follow");
		followToggle().click();
		await settle();
		expect(store.terminalFiles(A, false)).toEqual({ following: true, path: null });
	});

	it("starts paused where the setting says not to follow", async () => {
		useFilesPanelStore().takeCwd({ channelId: A, cwd: "/home/pi/src", source: "process" });
		mountBrowser({ followByDefault: false });
		await settle();
		expect(lastListed()).toEqual([A, undefined, false]);
		expect(followToggle().getAttribute("aria-pressed")).toBe("false");
		expect(status()).toContain("Terminal is in /home/pi/src");
	});
});

describe("the status and the Follow hint in the display language (#1349)", () => {
	const drop = "Affiche le dossier défini pour les emplacements inconnus";
	const nested =
		"Ce terminal est dans une session sur un autre hôte, et Lasterm ne suit que les dossiers de raspberrypi. Le suivi reprendra dès que le terminal communiquera un dossier de son propre hôte";
	it.each<[string, Record<string, unknown> | null, Record<string, unknown>, string, string]>([
		[
			"an agent to update",
			null,
			{},
			`Mettez à jour l’agent sur raspberrypi (menu de l’hôte › Mettre à jour l’agent) pour suivre le dossier de ce terminal | ${drop}`,
			"Mettez à jour l’agent sur raspberrypi (menu de l’hôte › Mettre à jour l’agent) pour suivre le dossier de ce terminal",
		],
		[
			"PowerShell",
			{ cwd: null, source: "process" },
			{ hostOs: "windows", shell: "pwsh.exe" },
			`PowerShell ne communique pas son dossier courant aux autres programmes | ${drop}`,
			"PowerShell ne communique pas son dossier courant aux autres programmes. Pour le suivre, activez « Communiquer le dossier courant » dans le profil de lancement de ce terminal (Windows uniquement), ou ajoutez report-directory.ps1 à $PROFILE",
		],
		[
			"WSL",
			{ cwd: null, source: "process" },
			{ hostOs: "windows", shell: "wsl.exe" },
			`WSL ne communique pas son dossier courant aux autres programmes | ${drop}`,
			"WSL ne communique pas son dossier courant aux autres programmes. Pour le suivre, faites-le communiquer par son invite sous forme de chemin Windows (OSC 9;9, avec wslpath -w) : voir « Following PowerShell's directory » dans docs/CONFIG_REFERENCE.md",
		],
		[
			"a program the agent does not read",
			{ cwd: null, source: "process" },
			{ hostOs: "windows", shell: "nu.exe" },
			`Impossible de suivre le dossier de ce shell | ${drop}`,
			"Lasterm ne lit pas le dossier courant de ce programme. Le suivi fonctionnera dès que le programme le communiquera (OSC 7 ou OSC 9;9)",
		],
		[
			"a session on another host",
			{ cwd: null, source: "shell", otherHost: "db01" },
			{},
			`Ce terminal affiche db01 ; ces fichiers sont ceux de raspberrypi | ${drop}`,
			nested,
		],
		[
			"a session left on a host without a name",
			{ cwd: "/home/pi/src", source: "shell", after: "" },
			{},
			`Le terminal était dans une session sur un autre hôte ; le dossier où il a été laissé reste affiché jusqu’à ce qu’il en communique un autre | ${drop}`,
			"Ce terminal était dans une session sur un autre hôte, et raspberrypi affiche le dossier où il a été laissé. Le suivi reprendra dès que le terminal communiquera un dossier de son propre hôte",
		],
		[
			"ssh in the foreground, over SSH commands",
			{ cwd: "/home/pi/src", source: "process", atPrompt: false, foreground: "ssh" },
			{ sftpUnavailable: true },
			"Suit le terminal | ssh est en cours d’exécution dans ce terminal : le dossier affiché est celui du shell | Via les commandes SSH : ce serveur ne propose pas SFTP",
			"",
		],
	])("says %s", async (_name, live, props, line, hint) => {
		const store = useFilesPanelStore();
		if (live !== null) {
			// `after`: a session on that host, then a resync that carries the directory left behind.
			const { after, ...report } = live;
			if (after !== undefined)
				store.takeCwd({ channelId: A, cwd: null, source: "shell", otherHost: after });
			store.takeCwd({ channelId: A, ...report }, after === undefined);
		}
		mountBrowser(props);
		await settle();
		await useDisplayLanguageStore().choose("fr");
		await nextTick();
		expect(status()).toBe(line);
		expect(followToggle().disabled).toBe(hint !== "");
		if (hint === "") return;
		expect(followToggle().getAttribute("title")).toBe(hint);
		const described = root.querySelector(`#${followToggle().getAttribute("aria-describedby")}`);
		expect(described?.textContent).toBe(hint);
	});
});

describe("Follow where the directory cannot be known (#1196)", () => {
	const hint = (): string => followToggle().getAttribute("title") ?? "";
	const unknown = { channelId: A, cwd: null, source: "process" as const };

	it("is disabled for PowerShell that reported nothing, with what makes it work", async () => {
		useFilesPanelStore().takeCwd(unknown);
		mountBrowser({ agentUpdatable: false, hostOs: "windows", shell: "pwsh.exe" });
		await settle();
		expect(followToggle().disabled).toBe(true);
		expect(followToggle().getAttribute("aria-pressed")).toBe("false");
		expect(followToggle().textContent?.trim()).toBe("Follow");
		expect(hint()).toContain("Report its directory");
		expect(hint()).toContain("report-directory.ps1");
		followToggle().click();
		await settle();
		// The terminal's preference is kept.
		expect(useFilesPanelStore().terminalFiles(A, true).following).toBe(true);
	});

	it("is disabled for a WSL terminal on a Windows host, with the WSL tooltip", async () => {
		useFilesPanelStore().takeCwd(unknown);
		mountBrowser({ agentUpdatable: false, hostOs: "windows", shell: "wsl.exe" });
		await settle();
		expect(followToggle().disabled).toBe(true);
		expect(hint()).toContain("wslpath -w");
		const described = root.querySelector(`#${followToggle().getAttribute("aria-describedby")}`);
		expect(described?.textContent).toBe(hint());
	});

	it("is disabled for a program the agent does not read on a Windows host", async () => {
		useFilesPanelStore().takeCwd(unknown);
		mountBrowser({ agentUpdatable: false, hostOs: "windows", shell: "nu.exe" });
		await settle();
		expect(followToggle().disabled).toBe(true);
		expect(hint()).toContain("OSC 9;9");
	});

	it("comes back and follows as soon as the terminal reports a directory", async () => {
		const store = useFilesPanelStore();
		store.takeCwd(unknown);
		mountBrowser({ agentUpdatable: false, hostOs: "windows", shell: "wsl.exe" });
		await settle();
		expect(followToggle().disabled).toBe(true);
		// Every move in the panel pauses following, the terminal's own too, and it is only done
		// once the terminal reports a directory of its own.
		store.takeCwd({ channelId: A, cwd: "/home/pi/src", source: "shell" });
		await settle();
		expect(followToggle().disabled).toBe(false);
		expect(followToggle().getAttribute("aria-pressed")).toBe("true");
		expect(followToggle().textContent?.trim()).toBe("Following");
		expect(lastListed()).toEqual([A, "/home/pi/src", false]);
	});

	it("keeps the pause, with another preference, through a remote report and back to a local one", async () => {
		const store = useFilesPanelStore();
		store.takeCwd({ channelId: A, cwd: "/home/pi/src", source: "shell" });
		store.browse(A, "/home/pi", false);
		mountBrowser({ agentUpdatable: false, hostOs: "linux", shell: "bash", followByDefault: false });
		await settle();
		expect(rows()).toEqual(["logs", "src", "notes.md"]);
		expect(followToggle().getAttribute("aria-pressed")).toBe("false");
		// A remote report disables Follow while the panel stays in the manually chosen folder.
		store.takeCwd({ channelId: A, cwd: null, source: "shell", otherHost: "db01" });
		await settle();
		expect(lastListed()).toEqual([A, "/home/pi", false]);
		expect(status()).toContain("This terminal shows db01; these are the files of raspberrypi");
		expect(store.terminalFiles(A, true)).toEqual({
			following: false,
			path: "/home/pi",
		});
		// A local report makes Follow available again and leaves the panel paused.
		store.takeCwd({ channelId: A, cwd: "/home/pi/src", source: "shell" });
		await settle();
		expect(lastListed()).toEqual([A, "/home/pi", false]);
		expect(rows()).toEqual(["logs", "src", "notes.md"]);
		expect(status()).not.toContain("another host");
		expect(store.terminalFiles(A, true)).toEqual({ following: false, path: "/home/pi" });
		expect(followToggle().disabled).toBe(false);
	});

	it("opens the configured fallback for a folder deleted after the session ends, then asks once there", async () => {
		const store = useFilesPanelStore();
		store.takeCwd({ channelId: A, cwd: "/home/pi/src", source: "shell" });
		mountBrowser({ agentUpdatable: false, hostOs: "linux", shell: "bash" });
		await settle();
		// A session on another host, on a folder that is gone here.
		store.takeCwd({ channelId: A, cwd: null, source: "shell", otherHost: "db01" });
		await settle();
		// The first configured-fallback answer fails too, so Retry itself is exercised.
		let fallbackFailures = 0;
		mocks.listHostFiles.mockImplementation(async (_channel, path) => {
			if (path === undefined && fallbackFailures === 0) {
				fallbackFailures++;
				return { ok: false, code: "NOT_FOUND", message: "fallback unavailable" };
			}
			return listing(path);
		});
		store.takeCwd({ channelId: A, cwd: "/home/pi/src/gone", source: "shell", otherHost: "db01" });
		await settle();
		const retry = [...root.querySelectorAll<HTMLButtonElement>("button")].find(
			(button) => button.textContent?.trim() === "Retry",
		);
		expect(retry).toBeDefined();
		retry?.click();
		await settle();
		expect(mocks.listHostFiles.mock.calls).toContainEqual([A, "/home/pi/src/gone", false]);
		expect(
			mocks.listHostFiles.mock.calls.filter((call) => call[1] === "/home/pi/src/gone"),
		).toHaveLength(1);
		expect(lastListed()).toEqual([A, undefined, false]);
		expect(rows()).toEqual(["in.txt"]);
		expect(status()).toContain("Showing the folder set for unknown directories");
		// It ends on a folder that is gone too: the configured fallback still stands.
		store.takeCwd({ channelId: A, cwd: "/home/pi", source: "shell" });
		await settle();
		expect(lastListed()).toEqual([A, undefined, false]);
		expect(rows()).toEqual(["in.txt"]);
		expect(status()).toContain("Showing the folder set for unknown directories");
		// A later remote report opens the remote folder, here too; back on the host, the fallback stands.
		store.takeCwd({ channelId: A, cwd: "/srv/app", source: "shell", otherHost: "db01" });
		await settle();
		expect(lastListed()).toEqual([A, "/srv/app", false]);
		store.takeCwd({ channelId: A, cwd: "/copied", source: "shell", otherHost: "db01" });
		await settle();
		expect(lastListed()).toEqual([A, "/copied", false]);
		store.takeCwd({ channelId: A, cwd: "/home/pi/unmade", source: "shell" });
		await settle();
		expect(lastListed()).toEqual([A, undefined, false]);
		expect(rows()).toEqual(["in.txt"]);
	});

	it("opening a folder in the list while disabled does not drop the preference", async () => {
		const store = useFilesPanelStore();
		store.takeCwd(unknown);
		store.browse(A, "/home/pi", true);
		mountBrowser({ agentUpdatable: false, hostOs: "linux", shell: "pwsh" });
		await settle();
		key(rowEl("logs"), "Enter");
		await settle();
		expect(lastListed()).toEqual([A, "/home/pi/logs", false]);
		expect(store.terminalFiles(A, false).following).toBe(true);
		store.takeCwd({ channelId: A, cwd: null, source: "shell", otherHost: "db01" });
		await settle();
		expect(lastListed()).toEqual([A, "/home/pi/logs", false]);
		expect(store.terminalFiles(A, false).following).toBe(true);
		store.takeCwd({ channelId: A, cwd: "/home/pi/src", source: "shell" });
		await settle();
		expect(followToggle().textContent?.trim()).toBe("Following");
	});

	it("follows the terminal's moves until a manual move pauses it", async () => {
		const store = useFilesPanelStore();
		store.takeCwd({ channelId: A, cwd: "/home/pi/src", source: "shell" });
		mountBrowser({ agentUpdatable: false, hostOs: "linux", shell: "bash" });
		await settle();
		expect(followToggle().getAttribute("aria-pressed")).toBe("true");
		// A terminal move is followed; it is not a manual move in the panel.
		store.takeCwd({ channelId: A, cwd: "/home/pi/src/lasterm", source: "shell" });
		await settle();
		expect(lastListed()).toEqual([A, "/home/pi/src/lasterm", false]);
		expect(store.terminalFiles(A, true).following).toBe(true);
		expect(followToggle().getAttribute("aria-pressed")).toBe("true");
		// Editing the path manually pauses Follow.
		key(rowEl("Cargo.toml"), "F2");
		await settle();
		const input = root.querySelector<HTMLInputElement>('input[aria-label="Path"]');
		expect(input).not.toBeNull();
		if (!input) return;
		input.value = "/home/pi";
		input.dispatchEvent(new Event("input"));
		key(input, "Enter");
		await settle();
		expect(lastListed()).toEqual([A, "/home/pi", false]);
		expect(store.terminalFiles(A, true).following).toBe(false);
		expect(followToggle().getAttribute("aria-pressed")).toBe("false");
		// Go there follows again at the terminal's current folder.
		root.querySelector<HTMLButtonElement>(".files-status button")?.click();
		await settle();
		expect(lastListed()).toEqual([A, "/home/pi/src/lasterm", false]);
		store.takeCwd({ channelId: A, cwd: "/home/pi/logs", source: "shell" });
		await settle();
		expect(lastListed()).toEqual([A, "/home/pi/logs", false]);
	});

	it("keeps following when a local directory is deleted, then follows the next valid report", async () => {
		const store = useFilesPanelStore();
		store.takeCwd({ channelId: A, cwd: "/home/pi/src", source: "shell" });
		mountBrowser({ agentUpdatable: false, hostOs: "linux", shell: "bash" });
		await settle();
		expect(followToggle().getAttribute("aria-pressed")).toBe("true");

		store.takeCwd({ channelId: A, cwd: "/home/pi/src/gone", source: "shell" });
		await settle();
		expect(store.terminalFiles(A, true).following).toBe(true);
		expect(lastListed()).toEqual([A, "/home/pi/src/gone", false]);

		store.takeCwd({ channelId: A, cwd: "/home/pi/logs", source: "shell" });
		await settle();
		expect(lastListed()).toEqual([A, "/home/pi/logs", false]);
		expect(store.terminalFiles(A, true).following).toBe(true);
		expect(followToggle().getAttribute("aria-pressed")).toBe("true");
	});

	it("pauses on a manual move during a remote session, then follows a fresh local report", async () => {
		const store = useFilesPanelStore();
		store.takeCwd({ channelId: A, cwd: null, source: "shell", otherHost: "db01" });
		mountBrowser({ agentUpdatable: false, hostOs: "linux", shell: "bash" });
		await settle();
		expect(followToggle().disabled).toBe(true);
		expect(followToggle().getAttribute("aria-pressed")).toBe("false");
		expect(followToggle().textContent?.trim()).toBe("Follow");
		expect(hint()).toBe(
			"This terminal is in a session on another host, and Lasterm follows directories on raspberrypi only. Follow works again when the terminal next reports a directory on its own host",
		);
		const described = root.querySelector(`#${followToggle().getAttribute("aria-describedby")}`);
		expect(described?.textContent).toBe(hint());
		expect(status()).toContain("This terminal shows db01; these are the files of raspberrypi");
		// Automatic remote reports do not overwrite the stored Follow preference.
		expect(store.terminalFiles(A, true).following).toBe(true);
		store.takeCwd({ channelId: A, cwd: "/srv/app", source: "shell", otherHost: "db01" });
		await settle();
		expect(lastListed()).toEqual([A, "/srv/app", false]);
		expect(store.terminalFiles(A, true).following).toBe(true);
		// The user's manual move, not the automatic report, pauses Follow.
		key(rowEl("README.md"), "F2");
		await settle();
		const input = root.querySelector<HTMLInputElement>('input[aria-label="Path"]');
		expect(input).not.toBeNull();
		if (!input) return;
		input.value = "/copied";
		input.dispatchEvent(new Event("input"));
		key(input, "Enter");
		await settle();
		expect(lastListed()).toEqual([A, "/copied", false]);
		expect(store.terminalFiles(A, true)).toEqual({ following: false, path: "/copied" });
		store.takeCwd({ channelId: A, cwd: null, source: "shell", otherHost: "db01" });
		await settle();
		expect(lastListed()).toEqual([A, "/copied", false]);
		// A real local report clears the remote reason without taking over the chosen folder.
		store.takeCwd({ channelId: A, cwd: "/home/pi/src", source: "shell" });
		await settle();
		expect(followToggle().disabled).toBe(false);
		expect(followToggle().getAttribute("aria-pressed")).toBe("false");
		expect(lastListed()).toEqual([A, "/copied", false]);
		expect(rows()).toEqual(["makefile"]);
		expect(status()).not.toContain("another host");
		// Follow can then be enabled again at the local directory just reported.
		followToggle().click();
		await settle();
		expect(followToggle().getAttribute("aria-pressed")).toBe("true");
		expect(lastListed()).toEqual([A, "/home/pi/src", false]);
	});

	it("stays enabled for cmd on a Windows host whose directory is null for a moment", async () => {
		useFilesPanelStore().takeCwd(unknown);
		mountBrowser({ agentUpdatable: false, hostOs: "windows", shell: "cmd.exe" });
		await settle();
		expect(followToggle().disabled).toBe(false);
	});

	it("stays enabled for a program the agent reads whose directory is null for a moment", async () => {
		useFilesPanelStore().takeCwd(unknown);
		mountBrowser({ agentUpdatable: false, hostOs: "linux", shell: "bash" });
		await settle();
		expect(followToggle().disabled).toBe(false);
		expect(followToggle().getAttribute("aria-pressed")).toBe("true");
	});
});

describe("the list and the path bar", () => {
	it("moves with the arrows, opens on Enter, goes up on Backspace back onto the folder left", async () => {
		useFilesPanelStore().browse(A, "/home/pi");
		mountBrowser();
		await settle();
		const list = root.querySelector('[role="grid"]') as HTMLElement;
		expect(list.getAttribute("aria-label")).toBe("Files in /home/pi");
		const current = () =>
			root.querySelector('[role="row"][tabindex="0"]')?.textContent?.trim() ?? "";
		expect(current()).toMatch(/^logs/);
		key(rowEl("logs"), "ArrowDown");
		await settle();
		expect(current()).toMatch(/^src/);
		key(rowEl("src"), "End");
		await settle();
		expect(current()).toMatch(/^notes\.md/);
		// Type-ahead.
		key(rowEl("notes.md"), "s");
		await settle();
		expect(current()).toMatch(/^src/);
		key(rowEl("src"), "Enter");
		await settle();
		expect(lastListed()).toEqual([A, "/home/pi/src", false]);
		key(rowEl("lasterm"), "Backspace");
		await settle();
		expect(lastListed()).toEqual([A, "/home/pi", false]);
		expect(current()).toMatch(/^src/);
	});

	describe("the keyboard in a folder opened (#1488)", () => {
		const focused = () => document.activeElement as HTMLElement;
		const typePath = async (path: string) => {
			root.querySelector(".files-crumbs")?.dispatchEvent(new MouseEvent("dblclick"));
			await settle();
			const field = root.querySelector<HTMLInputElement>(".files-path-input");
			if (field === null) throw new Error("no path field");
			field.value = path;
			field.dispatchEvent(new Event("input"));
			key(field, "Enter");
			await settle();
		};
		beforeEach(() => {
			const known = mocks.listHostFiles.getMockImplementation();
			mocks.listHostFiles.mockImplementation(async (...asked) => {
				if (asked[1] === "/nope")
					return { ok: false, code: "NOT_FOUND", message: "no such folder" };
				return (await known?.(...asked)) as FilesAnswer<FileListingView>;
			});
			useFilesPanelStore().browse(A, "/home/pi");
		});

		it("is on its first row after Enter, on an empty one's note, and goes up from there", async () => {
			mountBrowser();
			await settle();
			rowEl("src").focus();
			key(rowEl("src"), "Enter");
			await settle();
			expect(focused()).toBe(rowEl("lasterm"));
			key(focused(), "Backspace");
			await settle();
			expect(focused()).toBe(rowEl("src"));
			rowEl("logs").focus();
			key(rowEl("logs"), "Enter");
			await settle();
			expect(focused().textContent).toContain("empty");
			key(focused(), "ArrowDown");
			key(focused(), "Backspace");
			await settle();
			expect(focused()).toBe(rowEl("logs"));
		});

		it("is in the folder whose path is typed, after an empty one or a failure too", async () => {
			mountBrowser();
			await settle();
			await typePath("/home/pi/src");
			expect(focused()).toBe(rowEl("lasterm"));
			await typePath("/home/pi/logs");
			expect(focused().textContent).toContain("empty");
			await typePath("/nope");
			expect(focused().textContent?.trim()).toBe("Retry");
			await typePath("/home/pi/src");
			expect(focused()).toBe(rowEl("lasterm"));
		});

		it("is on Retry when the folder opened with Enter cannot be listed", async () => {
			mountBrowser();
			await settle();
			mocks.listHostFiles.mockResolvedValueOnce({ ok: false, code: "TIMEOUT", message: "late" });
			rowEl("src").focus();
			key(rowEl("src"), "Enter");
			await settle();
			expect(focused().textContent?.trim()).toBe("Retry");
		});

		it("is on nothing of the old folder while the one typed is awaited", async () => {
			mountBrowser();
			await settle();
			mocks.listHostFiles.mockReturnValueOnce(new Promise(() => undefined));
			await typePath("/home/pi/src");
			expect(focused().closest(".files-list")).toBeNull();
		});

		it("comes back to the list when the path typed is the one shown", async () => {
			mountBrowser();
			await settle();
			await typePath("/home/pi");
			expect(focused()).toBe(rowEl("logs"));
		});

		it("stays in the terminal when the folder shown changes", async () => {
			mountBrowser();
			await settle();
			const terminal = document.createElement("textarea");
			document.body.append(terminal);
			onTestFinished(() => terminal.remove());
			terminal.focus();
			rowEl("src").dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
			await settle();
			expect(rows()).toEqual(["lasterm", "todo.txt"]);
			expect(focused()).toBe(terminal);
			await typePath("/home/pi");
			rowEl("logs").focus();
			key(rowEl("logs"), "Enter");
			// Before the host answers, the user goes back to the terminal.
			terminal.focus();
			await settle();
			expect(focused()).toBe(terminal);
		});
	});

	it("says each row as what it is, and marks the folder shown in the path", async () => {
		useFilesPanelStore().browse(A, "/home/pi");
		mountBrowser();
		await settle();
		expect(rowEl("src").getAttribute("aria-label")).toBe("folder src");
		expect(rowEl("notes.md").getAttribute("aria-label")).toBe("file notes.md, 10 B");
		const crumbs = [...root.querySelectorAll(".files-crumb")].map((c) => c.textContent?.trim());
		expect(crumbs).toEqual(["/", "home", "pi"]);
		expect(root.querySelector('[aria-current="location"]')?.textContent?.trim()).toBe("pi");
		// A folder of the path opens it, and pauses following.
		(root.querySelectorAll<HTMLButtonElement>(".files-crumb")[1] as HTMLButtonElement).click();
		await settle();
		expect(lastListed()).toEqual([A, "/home", false]);
	});

	it("shows each entry's Mode and owner, — where the host gives none", async () => {
		const shown = (entries: FileEntryView[]) => {
			mocks.listHostFiles.mockImplementation(async () => ({
				ok: true,
				value: { path: "/srv/drop", entries, truncated: 0 },
			}));
		};
		shown([
			{ ...folder("bin"), mode: 0o40755, owner: "o", group: "g" },
			{ ...file("notes.md"), mode: 0o100644, owner: "o", group: "g" },
			{ ...file("boot.ini"), attributes: 0x20, owner: "o" },
			file("unknown"),
		]);
		useFilesPanelStore().browse(A, "/srv/drop");
		mountBrowser();
		await settle();
		const cells = (cell: string) =>
			[...root.querySelectorAll(".files-row")].map(
				(row) => row.querySelector(cell)?.textContent ?? "no cell",
			);
		const titles = () =>
			[...root.querySelectorAll(".files-row")].map(
				(row) => row.querySelector(".files-row__owner")?.getAttribute("title") ?? null,
			);
		expect(cells(".files-row__mode")).toEqual(["drwxr-xr-x", "-a----", "-rw-r--r--", "—"]);
		expect(cells(".files-row__owner")).toEqual(["o", "o", "o", "—"]);
		expect(titles()).toEqual(["Owner o", "Owner o", "Owner o", null]);
		// happy-dom measures no width: both columns count as hidden, so a row has them on hover.
		expect(rowEl("notes.md").getAttribute("title")).toBe(
			"Permissions -rw-r--r--\nOwner o\nGroup g",
		);
		expect(rowEl("boot.ini").getAttribute("title")).toBe("Attributes -a----\nOwner o");
		expect(rowEl("unknown").hasAttribute("title")).toBe(false);

		// A host that gives none: every row keeps its cells, with —.
		shown([folder("Users"), file("pagefile.sys")]);
		useFilesPanelStore().browse(A, "/srv/other");
		await settle();
		expect(rows()).toEqual(["Users", "pagefile.sys"]);
		expect(cells(".files-row__mode")).toEqual(["—", "—"]);
		expect(cells(".files-row__owner")).toEqual(["—", "—"]);
	});

	it.each([
		["fr", 1, "1 de plus non affiché."],
		["fr", 2, "2 de plus non affichés."],
		["de", 1, "1 weiteres wird nicht angezeigt."],
	])("agrees with the entries not shown, in %s: %i", async (locale, truncated, words) => {
		await useDisplayLanguageStore().choose(locale);
		mocks.listHostFiles.mockResolvedValue({
			ok: true,
			value: { path: "/home/pi", entries: [file("a.txt")], truncated },
		});
		mountBrowser();
		await settle();
		const foot = [...root.querySelectorAll(".files-note--foot")];
		expect(foot.map((el) => el.textContent?.trim().replaceAll("\u00a0", " "))).toEqual([words]);
	});

	it("names the root of a Windows host in the display language", async () => {
		useFilesPanelStore().takeCwd({ channelId: A, cwd: "C:/work", source: "shell" });
		mountBrowser({ hostOs: "windows" });
		await settle();
		const first = () => root.querySelector(".files-crumb")?.textContent?.trim();
		expect(first()).toBe("Drives");
		await useDisplayLanguageStore().choose("fr");
		await nextTick();
		expect(first()).toBe("Lecteurs");
	});

	it("edits the path as text on F2, and goes there on Enter", async () => {
		useFilesPanelStore().browse(A, "/home/pi");
		mountBrowser();
		await settle();
		key(rowEl("src"), "F2");
		await settle();
		const input = root.querySelector<HTMLInputElement>(
			'input[aria-label="Path"]',
		) as HTMLInputElement;
		expect(input.value).toBe("/home/pi");
		input.value = "/srv/drop";
		input.dispatchEvent(new Event("input"));
		key(input, "Enter");
		await settle();
		expect(lastListed()).toEqual([A, "/srv/drop", false]);
	});

	it("says a host that is not connected, and offers to connect it", async () => {
		mocks.listHostFiles.mockResolvedValue({ ok: false, code: "HOST_NOT_CONNECTED", message: "x" });
		mountBrowser();
		await settle();
		expect(root.querySelector(".files-failure")?.textContent).toContain(
			"raspberrypi is not connected.",
		);
		expect(root.querySelector(".files-failure")?.getAttribute("role")).toBe("alert");
		expect(
			[...root.querySelectorAll(".files-failure button")].map((b) => b.textContent?.trim()),
		).toEqual(["Retry", "Connect"]);
	});
});

describe("a new folder", () => {
	it("is the writer's: created where the panel is, then listed", async () => {
		useAuthStore().clientId = "ME";
		useWriteLockStore().handleWriteLock(A, "ME");
		useFilesPanelStore().browse(A, "/home/pi");
		mocks.createHostFolder.mockResolvedValue({ ok: true, value: { path: "/home/pi/new" } });
		mountBrowser();
		await settle();
		const create = [...root.querySelectorAll<HTMLButtonElement>(".files-actions button")].find(
			(b) => b.getAttribute("aria-label") === "New folder",
		) as HTMLButtonElement;
		expect(create.disabled).toBe(false);
		create.click();
		await settle();
		const name = root.querySelector<HTMLInputElement>(
			'input[aria-label="New folder name"]',
		) as HTMLInputElement;
		name.value = "new";
		name.dispatchEvent(new Event("input"));
		key(name, "Enter");
		await settle();
		expect(mocks.createHostFolder).toHaveBeenCalledWith(A, "/home/pi/new");
	});

	it("is disabled for a reader, with the reason in words and a way to ask for the lock", async () => {
		useFilesPanelStore().browse(A, "/home/pi");
		mountBrowser({ writer: false });
		await settle();
		const create = [...root.querySelectorAll<HTMLButtonElement>(".files-actions button")].find(
			(b) => b.getAttribute("aria-label") === "New folder",
		) as HTMLButtonElement;
		expect(create.disabled).toBe(true);
		const note = root.querySelector(".files-actions__note") as HTMLElement;
		expect(note.textContent).toContain("Only the writer can upload or create folders here.");
		expect(create.getAttribute("aria-describedby")).toBe(note.id);
		// Nor does "Upload" open for a reader (#837), and it says why the same way.
		expect(uploadButton().disabled).toBe(true);
		expect(uploadButton().getAttribute("aria-describedby")).toBe(note.id);
		// Reading is anyone's: "Download…" is held back by the selection alone.
		const download = root.querySelector<HTMLButtonElement>("[data-files-download]");
		expect(download?.disabled).toBe(true);
		expect(
			document.getElementById(download?.getAttribute("aria-describedby") ?? "")?.textContent,
		).toBe("Select what to download");
		expect(download?.title).toBe("Select what to download");
		// Readers still browse.
		expect(rows()).toEqual(["logs", "src", "notes.md"]);
		note.querySelector<HTMLButtonElement>("button")?.click();
		expect(sent).toEqual([{ type: "WRITE_CLAIM", channelId: A }]);
	});
});

describe("Download… (#840)", () => {
	const downloadButton = (): HTMLButtonElement =>
		[...root.querySelectorAll<HTMLButtonElement>(".files-actions [data-files-download]")].find(
			(b) => (b.textContent ?? "").includes("Download"),
		) as HTMLButtonElement;

	function showEntries(entries: FileEntryView[]): void {
		mocks.listHostFiles.mockImplementation(async () => ({
			ok: true,
			value: { path: "/srv/drop", entries, truncated: 0, start: "fallback" },
		}));
	}

	afterEach(() => {
		// The anchor's click and the platform, stubbed by a test that may have failed.
		vi.restoreAllMocks();
		mocks.tauri = false;
		mocks.hubFetch.mockReset();
	});

	it("download a file as a reader", async () => {
		// Browser: a ticket through the bearer, then an anchor that carries only the ticket.
		showEntries([file("report.txt")]);
		mocks.hubFetch.mockResolvedValue(
			new Response(JSON.stringify({ ticket: "T1", expires_in: 60 }), { status: 200 }),
		);
		const clicked: string[] = [];
		const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
			this: HTMLAnchorElement,
		) {
			clicked.push(this.href);
		});
		useAuthStore().token = "SECRET-BEARER";
		mountBrowser({ writer: false });
		await settle();
		rowEl("report.txt").click();
		await nextTick();
		expect(downloadButton().disabled).toBe(false);
		downloadButton().click();
		await settle();
		const [url, init] = mocks.hubFetch.mock.calls[0] ?? [];
		expect(String(url)).toContain(`/api/channels/${A}/files/content-ticket`);
		expect(JSON.parse(String((init as RequestInit).body))).toEqual({
			path: "/srv/drop/report.txt",
		});
		expect(clicked).toHaveLength(1);
		// Only the ticket: no bearer under any name, nothing else in the query.
		expect(clicked[0]).toBe(`https://127.0.0.1:4100/api/channels/${A}/files/content?ticket=T1`);
		expect(clicked[0]).not.toContain("SECRET-BEARER");
		click.mockRestore();
	});

	it("download a file as a reader: on the desktop, through the save dialog and the engine", async () => {
		mocks.tauri = true;
		mocks.chooseFile.mockResolvedValueOnce({
			folder: { id: "D2", path: "D:\\Backup" },
			name: "mine.txt",
		});
		showEntries([file("a:b.txt")]);
		const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
		mountBrowser({ writer: false });
		await settle();
		rowEl("a:b.txt").click();
		await nextTick();
		downloadButton().click();
		await vi.waitFor(() => expect(mocks.start).toHaveBeenCalledTimes(1));
		expect(mocks.chooseFile.mock.calls).toEqual([["a_b.txt"]]);
		// The dialog asked its own question: no count, and no answer given for it.
		expect(mocks.start.mock.calls[0]?.[0]).toEqual({
			folderId: "D2",
			countId: null,
			hostId: "H",
			hostLabel: "raspberrypi",
			channelId: A,
			label: "mine.txt",
			items: [{ source: "/srv/drop/a:b.txt", path: "mine.txt", kind: "file", size: 10 }],
			existing: null,
		});
		expect(mocks.hubFetch).not.toHaveBeenCalled();
		// Followed in its row, not in a toast.
		expect(useToastStore().messages).toEqual([]);
		platform.mockRestore();
	});

	it.each([
		["the dialog", "chooseFile", "The save dialog could not be shown: no desktop"],
		["the start", "start", "The download could not be started: no desktop"],
	] as const)(
		"download a file as a reader: on the desktop, %s that fails is said",
		async (_, step, said) => {
			mocks.tauri = true;
			mocks.chooseFile.mockResolvedValueOnce({ folder: { id: "D2", path: "D:" }, name: "x" });
			mocks[step].mockReset();
			mocks[step].mockRejectedValueOnce("DIALOG_CLOSED: no desktop");
			showEntries([file("report.txt")]);
			mountBrowser({ writer: false });
			await settle();
			rowEl("report.txt").click();
			await nextTick();
			downloadButton().click();
			await vi.waitFor(() => expect(document.querySelector('[role="alert"]')).not.toBeNull());
			expect(document.querySelector('[role="alert"]')?.textContent?.trim()).toBe(said);
		},
	);

	it("download a file as a reader: a refusal without a sentence of its own says the hub's words", async () => {
		showEntries([file("report.txt")]);
		mocks.hubFetch.mockResolvedValue(
			new Response(
				JSON.stringify({
					error: {
						code: "SOME_REFUSAL",
						message: "The hub said no",
					},
				}),
				{ status: 404 },
			),
		);
		mountBrowser({ writer: false });
		await settle();
		rowEl("report.txt").click();
		await nextTick();
		downloadButton().click();
		await settle();
		const alert = document.querySelector('[role="alert"]');
		expect(alert?.textContent?.trim()).toBe("report.txt could not be downloaded: The hub said no");
		await useDisplayLanguageStore().choose("fr");
		await nextTick();
		expect(alert?.textContent?.trim()).toBe(
			"Impossible de télécharger report.txt : The hub said no",
		);
		expect(mocks.hubFetch).toHaveBeenCalledTimes(1);
	});

	const reason = () =>
		root.querySelector(`#${CSS.escape(downloadButton().getAttribute("aria-describedby") ?? "")}`)
			?.textContent;
	const notes = (): string =>
		[...root.querySelectorAll(".files-actions__note")]
			.map((el) => (el.textContent ?? "").replace(/\s+/g, " ").trim())
			.join(" | ");
	const card = (): HTMLElement | null => root.querySelector(".download-card");
	const other = (name: string): FileEntryView => ({ ...file(name), kind: "other" });

	it("downloads a selection: a folder, a file and a link, as a reader", async () => {
		mocks.tauri = true;
		showEntries([folder("www"), file("notes.md"), link("latest"), file("unselected.txt")]);
		mocks.readHostTree.mockResolvedValue({
			ok: true,
			value: { entries: [{ relPath: "index.html", kind: "file", size: 5 }] },
		});
		mountBrowser({ writer: false });
		await settle();
		rowEl("www").click();
		for (const name of ["notes.md", "latest"]) {
			rowEl(name).dispatchEvent(new MouseEvent("click", { ctrlKey: true, bubbles: true }));
		}
		await nextTick();
		expect(downloadButton().textContent?.trim()).toBe("Download 2 items…");
		expect(downloadButton().disabled).toBe(false);
		expect(notes()).toContain("3 selected, 1 link will be left out · Clear selection");
		downloadButton().click();
		await vi.waitFor(() =>
			expect(card()?.querySelector<HTMLButtonElement>("[data-download-start]")?.disabled).toBe(
				false,
			),
		);
		// The card takes the place of the actions.
		expect(root.querySelector(".files-actions")).toBeNull();
		card()?.querySelector<HTMLButtonElement>("[data-download-start]")?.click();
		await vi.waitFor(() => expect(mocks.start).toHaveBeenCalledTimes(1));
		expect(mocks.readHostTree.mock.calls.map(([host, path]) => [host, path])).toEqual([
			["H", "/srv/drop/www"],
		]);
		expect(mocks.start.mock.calls[0]?.[0]).toMatchObject({ channelId: A, hostId: "H" });
		expect(mocks.start.mock.calls[0]?.[0].items).toEqual([
			{ source: "/srv/drop/www", path: "www", kind: "folder", size: null },
			{ source: "/srv/drop/www/index.html", path: "www/index.html", kind: "file", size: 5 },
			{ source: "/srv/drop/notes.md", path: "notes.md", kind: "file", size: 10 },
		]);
		await settle();
		expect(card()).toBeNull();
		expect(root.querySelector(".files-actions")).not.toBeNull();
	});

	it("downloads a selection: a file and a link go through the card, one file does not", async () => {
		mocks.tauri = true;
		showEntries([file("notes.md"), link("latest")]);
		mountBrowser({ writer: false });
		await settle();
		rowEl("notes.md").click();
		await nextTick();
		expect(downloadButton().textContent?.trim()).toBe("Download…");
		downloadButton().click();
		await vi.waitFor(() => expect(mocks.chooseFile).toHaveBeenCalledTimes(1));
		await settle();
		expect(card()).toBeNull();
		// Left without a name: nothing starts.
		expect(mocks.start).not.toHaveBeenCalled();
		key(rowEl("notes.md"), "a", { ctrlKey: true });
		await nextTick();
		downloadButton().click();
		await settle();
		expect(card()).not.toBeNull();
		expect(mocks.chooseFile).toHaveBeenCalledTimes(1);
	});

	it.each([
		["nothing", [folder("www")], "Select what to download"],
		[
			"only a link",
			[link("latest")],
			"Links are not followed — open the folder the link points to",
		],
		["only a socket", [other("run.sock")], "Only files and folders can be downloaded"],
	])("downloads a selection: disabled with its reason, %s", async (what, entries, expected) => {
		mocks.tauri = true;
		showEntries(entries);
		mountBrowser();
		await settle();
		if (what !== "nothing") rowEl(entries[0]?.name ?? "").click();
		await nextTick();
		expect(downloadButton().disabled).toBe(true);
		expect(reason()).toBe(expected);
	});

	it("downloads a selection: a whole drive is refused, a folder of it is not", async () => {
		mocks.tauri = true;
		mocks.listHostFiles.mockImplementation(async (_channel, path) => ({
			ok: true,
			value:
				path === "C:\\"
					? { path, entries: [folder("logs")], truncated: 0 }
					: { path: "/", entries: [folder("C:\\")], truncated: 0, start: "home" },
		}));
		mountBrowser({ hostOs: "windows" });
		await settle();
		rowEl("C:\\").click();
		await nextTick();
		expect(downloadButton().disabled).toBe(true);
		expect(reason()).toBe("A whole drive cannot be downloaded. Open it and select what you need.");
		useFilesPanelStore().browse(A, "C:\\");
		await settle();
		rowEl("logs").click();
		await nextTick();
		expect(downloadButton().disabled).toBe(false);
	});

	it("downloads a selection: in a browser, a folder gets the archive's card, a file none", async () => {
		showEntries([folder("www"), file("notes.md")]);
		mountBrowser();
		await settle();
		rowEl("notes.md").click();
		await nextTick();
		expect(downloadButton().disabled).toBe(false);
		downloadButton().click();
		await settle();
		expect(card()).toBeNull();
		mocks.readHostTree.mockResolvedValue({ ok: true, value: { entries: [] } });
		rowEl("www").click();
		await nextTick();
		downloadButton().click();
		await vi.waitFor(() => expect(card()?.textContent).toContain("One file: www.zip"));
	});

	it("downloads a selection: in a browser, several entries, by a reader", async () => {
		vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
		showEntries([file("Notes.md"), file("notes.md")]);
		mountBrowser({ writer: false });
		await settle();
		rowEl("notes.md").click();
		key(rowEl("notes.md"), "a", { ctrlKey: true });
		await nextTick();
		expect(downloadButton().disabled).toBe(false);
		downloadButton().click();
		await vi.waitFor(() => expect(card()?.textContent).toContain("One file: drop.zip"));
		// This browser runs on Windows, which takes the two names for one.
		expect(card()?.textContent).toContain("notes (2).md");
	});
});

describe("the selection (#840)", () => {
	const selected = (): string[] =>
		[...root.querySelectorAll<HTMLElement>('.files-row[aria-selected="true"]')].map(
			(row) => row.querySelector(".files-row__name")?.textContent ?? "",
		);
	const click = (name: string, init: MouseEventInit = {}): void => {
		rowEl(name).dispatchEvent(new MouseEvent("click", { bubbles: true, ...init }));
	};
	const currentRow = (): HTMLElement =>
		root.querySelector<HTMLElement>('.files-row[tabindex="0"]') as HTMLElement;
	const FIVE = ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"];
	let entries: FileEntryView[];
	let truncated: number;

	beforeEach(async () => {
		entries = FIVE.map(file);
		truncated = 0;
		mocks.tauri = true;
		mocks.listHostFiles.mockImplementation(async (_channel, path) => ({
			ok: true,
			value: { path: path ?? "/srv/drop", entries, truncated, start: "fallback" },
		}));
		mountBrowser();
		await settle();
	});

	afterEach(() => {
		mocks.tauri = false;
	});

	it("selects several entries with the mouse", async () => {
		expect(root.querySelector('[role="grid"]')?.getAttribute("aria-multiselectable")).toBe("true");
		expect(selected()).toEqual([]);
		click("b.txt");
		await nextTick();
		expect(selected()).toEqual(["b.txt"]);
		expect(rowEl("a.txt").getAttribute("aria-selected")).toBe("false");
		click("d.txt", { ctrlKey: true });
		await nextTick();
		expect(selected()).toEqual(["b.txt", "d.txt"]);
		click("b.txt", { ctrlKey: true });
		await nextTick();
		expect(selected()).toEqual(["d.txt"]);
		// The range runs from the last row toggled or selected alone, either way.
		click("d.txt");
		click("b.txt", { shiftKey: true });
		await nextTick();
		expect(selected()).toEqual(["b.txt", "c.txt", "d.txt"]);
		click("e.txt", { shiftKey: true });
		await nextTick();
		expect(selected()).toEqual(["d.txt", "e.txt"]);
		click("a.txt");
		await nextTick();
		expect(selected()).toEqual(["a.txt"]);
	});

	it("selects several entries with the keyboard", async () => {
		key(currentRow(), "ArrowDown");
		await nextTick();
		expect(selected()).toEqual(["b.txt"]);
		key(currentRow(), "ArrowDown", { shiftKey: true });
		await nextTick();
		key(currentRow(), "ArrowDown", { shiftKey: true });
		await nextTick();
		expect(selected()).toEqual(["b.txt", "c.txt", "d.txt"]);
		key(currentRow(), "ArrowUp", { shiftKey: true });
		await nextTick();
		expect(selected()).toEqual(["b.txt", "c.txt"]);
		// Ctrl+arrow moves alone; Ctrl+Space adds the row it reached.
		key(currentRow(), "ArrowDown", { ctrlKey: true });
		await nextTick();
		key(currentRow(), "ArrowDown", { ctrlKey: true });
		await nextTick();
		expect(selected()).toEqual(["b.txt", "c.txt"]);
		key(currentRow(), " ", { ctrlKey: true });
		await nextTick();
		expect(selected()).toEqual(["b.txt", "c.txt", "e.txt"]);
		key(currentRow(), " ", { ctrlKey: true });
		await nextTick();
		expect(selected()).toEqual(["b.txt", "c.txt"]);
		key(currentRow(), "a", { ctrlKey: true });
		await nextTick();
		expect(selected()).toEqual(FIVE);
	});

	it("selects several entries: a range after Ctrl+A runs from the current row", async () => {
		click("b.txt");
		await nextTick();
		for (let step = 0; step < 2; step++) {
			key(currentRow(), "ArrowDown", { ctrlKey: true });
			await nextTick();
		}
		key(currentRow(), "a", { ctrlKey: true });
		key(currentRow(), "ArrowDown", { shiftKey: true });
		await nextTick();
		expect(selected()).toEqual(["d.txt", "e.txt"]);
	});

	it("selects several entries, kept by name through a refresh and ended by a folder change", async () => {
		click("b.txt");
		click("d.txt", { ctrlKey: true });
		// One of the two is gone, and the other is a row lower.
		entries = ["0.txt", "a.txt", "aa.txt", "c.txt", "d.txt", "e.txt"].map(file);
		root.querySelector<HTMLButtonElement>('[aria-label="Refresh"]')?.click();
		await settle();
		expect(selected()).toEqual(["d.txt"]);
		useFilesPanelStore().browse(A, "/srv/app");
		await settle();
		expect(selected()).toEqual([]);
	});

	it("selects several entries: Ctrl+A in a listing cut short, and the card says so", async () => {
		truncated = 12;
		root.querySelector<HTMLButtonElement>('[aria-label="Refresh"]')?.click();
		await settle();
		const open = async (): Promise<string> => {
			[...root.querySelectorAll<HTMLButtonElement>(".files-actions [data-files-download]")]
				.find((button) => (button.textContent ?? "").includes("Download"))
				?.click();
			await settle();
			const text = root.querySelector(".download-card")?.textContent ?? "none";
			key(root.querySelector(".download-card") as HTMLElement, "Escape");
			await settle();
			// The card gone, the keyboard is back on the list.
			expect(document.activeElement).toBe(currentRow());
			return text;
		};
		key(currentRow(), "a", { ctrlKey: true });
		await nextTick();
		expect(await open()).toContain("The panel shows only part of this folder");
		click("a.txt");
		click("b.txt", { ctrlKey: true });
		await nextTick();
		expect(await open()).not.toContain("The panel shows only part of this folder");
	});
});

describe("column headers, sorting, widths and the columns chosen (#1209)", () => {
	const sized = (name: string, size: number): FileEntryView => ({ ...file(name), size });
	const show = (entries: FileEntryView[]): void => {
		mocks.listHostFiles.mockImplementation(async () => ({
			ok: true,
			value: { path: "/srv/drop", entries, truncated: 0 },
		}));
	};
	const headers = (): HTMLElement[] => [
		...root.querySelectorAll<HTMLElement>('[role="columnheader"]'),
	];
	const label = (el: HTMLElement): string =>
		el.querySelector(".files-sort__label")?.textContent?.trim() ?? "";
	const header = (name: string): HTMLElement =>
		headers().find((el) => label(el) === name) as HTMLElement;
	const sortButton = (name: string): HTMLButtonElement =>
		header(name).querySelector("button") as HTMLButtonElement;
	const resizer = (column: string): HTMLElement =>
		root.querySelector(`[data-resize="${column}"]`) as HTMLElement;
	/** What the hub is told to keep, from the PUT bodies, in order. */
	const saved = (): unknown[] =>
		mocks.hubFetch.mock.calls
			.filter(([url]) => String(url).endsWith("/api/config/ui"))
			.map(([, init]) => JSON.parse(String(init?.body)));
	const menuRequest = (): MouseEvent =>
		new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 10 });

	beforeEach(() => {
		useAuthStore().token = "t";
		mocks.hubFetch.mockReset();
		mocks.hubFetch.mockImplementation(async () => new Response("{}", { status: 200 }));
		show([
			sized("big.bin", 3000),
			folder("zdir"),
			sized("small.txt", 5),
			sized("mid.log", 200),
			folder("adir"),
		]);
		useFilesPanelStore().browse(A, "/srv/drop");
	});

	it("exposes a grid with a column header for each column, and the sort state", async () => {
		mountBrowser();
		await settle();
		const grid = root.querySelector('[role="grid"]') as HTMLElement;
		expect(grid.getAttribute("aria-label")).toBe("Files in /srv/drop");
		expect(grid.getAttribute("aria-rowcount")).toBe("6");
		expect(headers().map(label)).toEqual(["Name", "Size", "Modified", "Mode", "Owner"]);
		expect(headers().map((el) => el.getAttribute("aria-sort"))).toEqual([
			"ascending",
			"none",
			"none",
			"none",
			"none",
		]);
		expect(rows()).toEqual(["adir", "zdir", "big.bin", "mid.log", "small.txt"]);
		expect(rowEl("adir").getAttribute("aria-rowindex")).toBe("2");
		expect(rowEl("adir").querySelector('[role="gridcell"]')).not.toBeNull();
	});

	it("sorts by Size ascending, then descending, folders first, and by Name back again", async () => {
		mountBrowser();
		await settle();
		sortButton("Size").click();
		await settle();
		expect(rows()).toEqual(["adir", "zdir", "small.txt", "mid.log", "big.bin"]);
		expect(header("Size").getAttribute("aria-sort")).toBe("ascending");
		expect(header("Name").getAttribute("aria-sort")).toBe("none");
		sortButton("Size").click();
		await settle();
		expect(rows()).toEqual(["adir", "zdir", "big.bin", "mid.log", "small.txt"]);
		expect(header("Size").getAttribute("aria-sort")).toBe("descending");
		sortButton("Name").click();
		await settle();
		expect(rows()).toEqual(["adir", "zdir", "big.bin", "mid.log", "small.txt"]);
		sortButton("Name").click();
		await settle();
		expect(rows()).toEqual(["zdir", "adir", "small.txt", "mid.log", "big.bin"]);
		expect(header("Name").getAttribute("aria-sort")).toBe("descending");
	});

	it("keeps the keyboard on the same entry when the order changes", async () => {
		mountBrowser();
		await settle();
		key(rowEl("adir"), "End");
		await settle();
		expect(root.querySelector('[role="row"][tabindex="0"]')?.textContent).toContain("small.txt");
		sortButton("Size").click();
		await settle();
		expect(root.querySelector('[role="row"][tabindex="0"]')?.textContent).toContain("small.txt");
		expect(rows()).toEqual(["adir", "zdir", "small.txt", "mid.log", "big.bin"]);
		key(rowEl("adir"), "Home");
		await settle();
		sortButton("Size").click();
		await settle();
		expect(root.querySelector('[role="row"][tabindex="0"]')?.textContent).toContain("adir");
	});

	it("resizes a column from the keyboard on its edge, and keeps the width", async () => {
		mountBrowser();
		await settle();
		const edge = resizer("size");
		expect(edge.getAttribute("role")).toBe("separator");
		expect(edge.getAttribute("aria-label")).toBe("Resize Size column");
		expect(edge.getAttribute("aria-valuenow")).toBe("52");
		key(edge, "ArrowLeft");
		await settle();
		expect(edge.getAttribute("aria-valuenow")).toBe("60");
		key(edge, "ArrowLeft", { shiftKey: true });
		await settle();
		expect(edge.getAttribute("aria-valuenow")).toBe("92");
		key(edge, "ArrowRight");
		await settle();
		expect(edge.getAttribute("aria-valuenow")).toBe("84");
		expect(saved().at(-1)).toEqual({ layout: { filesSizeWidth: 84 } });
		key(edge, "Home");
		await settle();
		expect(edge.getAttribute("aria-valuenow")).toBe("40");
		key(edge, "End");
		await settle();
		expect(edge.getAttribute("aria-valuenow")).toBe("400");
		expect(saved().at(-1)).toEqual({ layout: { filesSizeWidth: 400 } });
		edge.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
		await settle();
		expect(edge.getAttribute("aria-valuenow")).toBe("52");
	});

	it("opens with the widths saved in [layout], each column its own", async () => {
		useConfigStore().uiConfig = {
			onChannelDead: "readonly",
			layout: {
				...DEFAULT_LAYOUT_CONFIG,
				filesOwnerWidth: 130,
				filesModifiedWidth: 111,
				filesModeWidth: 99,
			},
		};
		mountBrowser();
		await settle();
		expect(resizer("owner").getAttribute("aria-valuenow")).toBe("130");
		expect(resizer("modified").getAttribute("aria-valuenow")).toBe("111");
		expect(resizer("mode").getAttribute("aria-valuenow")).toBe("99");
		expect(resizer("size").getAttribute("aria-valuenow")).toBe("52");
	});

	it("saves each column's width under its own key", async () => {
		mountBrowser();
		await settle();
		key(resizer("modified"), "ArrowLeft");
		await settle();
		expect(saved().at(-1)).toEqual({ layout: { filesModifiedWidth: 72 } });
		key(resizer("mode"), "ArrowLeft");
		await settle();
		expect(saved().at(-1)).toEqual({ layout: { filesModeWidth: 78 } });
		key(resizer("owner"), "ArrowLeft");
		await settle();
		expect(saved().at(-1)).toEqual({ layout: { filesOwnerWidth: 88 } });
	});

	it("keeps the width a drag of the edge ends on", async () => {
		mountBrowser();
		await settle();
		const edge = resizer("size");
		const pointer = (type: string, clientX: number): void => {
			edge.dispatchEvent(
				new PointerEvent(type, { bubbles: true, cancelable: true, clientX, button: 0 }),
			);
		};
		pointer("pointerdown", 300);
		pointer("pointermove", 270);
		await settle();
		expect(edge.getAttribute("aria-valuenow")).toBe("82");
		expect(saved()).toEqual([]);
		pointer("pointerup", 270);
		await settle();
		expect(saved()).toEqual([{ layout: { filesSizeWidth: 82 } }]);
	});

	it("hides a column from the headers' menu, and brings it back", async () => {
		mountBrowser();
		await settle();
		const visible = (name: string) => header(name).style.display !== "none";
		header("Modified").dispatchEvent(menuRequest());
		await settle();
		const menu = document.querySelector('[role="menu"]') as HTMLElement;
		expect(menu.getAttribute("aria-label")).toBe("Columns");
		const items = [...menu.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')];
		expect(items.map((el) => [el.textContent?.trim(), el.getAttribute("aria-checked")])).toEqual([
			["Size", "true"],
			["Modified", "true"],
			["Mode", "true"],
			["Owner", "true"],
		]);
		(items[1] as HTMLElement).click();
		await settle();
		expect(saved().at(-1)).toEqual({ layout: { filesColumns: "size,mode,owner" } });
		expect(visible("Modified")).toBe(false);
		expect(visible("Size")).toBe(true);
		expect(rowEl("big.bin").querySelector<HTMLElement>(".files-row__modified")?.style.display).toBe(
			"none",
		);
		expect(
			[...document.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')].map((el) =>
				el.getAttribute("aria-checked"),
			),
		).toEqual(["true", "false", "true", "true"]);
		(document.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')[1] as HTMLElement).click();
		await settle();
		expect(saved().at(-1)).toEqual({ layout: { filesColumns: "size,modified,mode,owner" } });
		expect(visible("Modified")).toBe(true);
	});

	it("chooses columns for this window where nothing saves them", async () => {
		useAuthStore().token = null;
		mountBrowser();
		await settle();
		header("Modified").dispatchEvent(menuRequest());
		await settle();
		const item = [...document.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')][1];
		item?.click();
		await settle();
		expect(header("Modified").style.display).toBe("none");
		expect(saved()).toEqual([]);
	});

	it("tells a hidden column's value in the row's tooltip", async () => {
		useConfigStore().uiConfig = {
			onChannelDead: "readonly",
			layout: { ...DEFAULT_LAYOUT_CONFIG, filesColumns: "" },
		};
		mountBrowser();
		await settle();
		expect(rowEl("big.bin").getAttribute("title")).toBe("Size 2.9 KB");
		await useDisplayLanguageStore().choose("fr");
		await nextTick();
		expect(rowEl("big.bin").getAttribute("title")).toBe("Taille : 2,9 Ko");
		expect(rowEl("big.bin").querySelector(".files-row__size")?.textContent).toBe("2,9 Ko");
		expect(rowEl("big.bin").getAttribute("aria-label")).toContain("2,9 Ko");
		expect(rowEl("adir").hasAttribute("title")).toBe(false);
	});

	it("keeps the keyboard on the same file when a refresh puts it elsewhere in the order", async () => {
		mountBrowser();
		await settle();
		sortButton("Size").click();
		await settle();
		// By size: adir, zdir, small.txt (5), mid.log (200), big.bin (3000). The keyboard is on small.txt.
		key(rowEl("adir"), "ArrowDown");
		key(rowEl("zdir"), "ArrowDown");
		await settle();
		expect(root.querySelector('[role="row"][tabindex="0"]')?.textContent).toContain("small.txt");
		// It grows past the others on the host; the refresh lists it last.
		show([
			sized("big.bin", 3000),
			folder("zdir"),
			sized("small.txt", 9000),
			sized("mid.log", 200),
			folder("adir"),
		]);
		(root.querySelector('button[aria-label="Refresh"]') as HTMLButtonElement).click();
		await settle();
		expect(rows()).toEqual(["adir", "zdir", "mid.log", "big.bin", "small.txt"]);
		expect(root.querySelector('[role="row"][tabindex="0"]')?.textContent).toContain("small.txt");
	});

	it("draws the row the keyboard is on in index order, wherever the list is scrolled", async () => {
		show(Array.from({ length: 200 }, (_, i) => sized(`f${String(i).padStart(3, "0")}`, i)));
		mountBrowser();
		await settle();
		const list = root.querySelector(".files-list") as HTMLElement;
		list.scrollTop = 24 * 120;
		list.dispatchEvent(new Event("scroll"));
		await settle();
		const indexes = [...root.querySelectorAll<HTMLElement>(".files-row")].map((el) =>
			Number(el.getAttribute("aria-rowindex")),
		);
		expect(indexes).toContain(2);
		expect(indexes).toEqual([...indexes].sort((a, b) => a - b));
	});

	it("drops a drag that the pointer's cancellation interrupts, without writing", async () => {
		mountBrowser();
		await settle();
		const edge = resizer("size");
		const pointer = (type: string, clientX: number, pointerId = 1): void => {
			edge.dispatchEvent(
				new PointerEvent(type, { bubbles: true, cancelable: true, clientX, button: 0, pointerId }),
			);
		};
		pointer("pointerdown", 300);
		pointer("pointermove", 270);
		await settle();
		expect(edge.getAttribute("aria-valuenow")).toBe("82");
		pointer("pointercancel", 270);
		await settle();
		expect(edge.getAttribute("aria-valuenow")).toBe("52");
		expect(saved()).toEqual([]);
	});

	it("follows the first pointer of a drag only, and writes nothing for a click", async () => {
		mountBrowser();
		await settle();
		const edge = resizer("size");
		const pointer = (type: string, clientX: number, pointerId: number): void => {
			edge.dispatchEvent(
				new PointerEvent(type, { bubbles: true, cancelable: true, clientX, button: 0, pointerId }),
			);
		};
		pointer("pointerdown", 300, 1);
		pointer("pointerdown", 500, 2);
		pointer("pointermove", 100, 2);
		pointer("pointerup", 100, 2);
		await settle();
		expect(edge.getAttribute("aria-valuenow")).toBe("52");
		expect(saved()).toEqual([]);
		pointer("pointermove", 290, 1);
		pointer("pointerup", 290, 1);
		await settle();
		expect(saved()).toEqual([{ layout: { filesSizeWidth: 62 } }]);
		// A press and release on the edge with no move keeps what is there.
		pointer("pointerdown", 300, 3);
		pointer("pointerup", 300, 3);
		await settle();
		expect(saved()).toHaveLength(1);
	});

	it("reserves Escape to the menu while it is open", async () => {
		mountBrowser();
		await settle();
		header("Size").dispatchEvent(menuRequest());
		await settle();
		expect(document.querySelector('[role="menu"]')?.hasAttribute("data-app-menu")).toBe(true);
	});

	it.each(["Tab", "Escape"])(
		"puts the keyboard on Name on %s when the choice hid the header it came from",
		async (leave) => {
			mountBrowser();
			await settle();
			const origin = sortButton("Modified");
			origin.focus();
			origin.dispatchEvent(menuRequest());
			await settle();
			const menu = document.querySelector('[role="menu"]') as HTMLElement;
			const modified = [...menu.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')][1];
			modified?.click();
			await settle();
			expect(header("Modified").style.display).toBe("none");
			expect(document.querySelector('[role="menu"]')?.contains(document.activeElement)).toBe(true);
			key(modified as HTMLElement, leave);
			await settle();
			expect(document.querySelector('[role="menu"]')).toBeNull();
			expect(document.activeElement).toBe(sortButton("Name"));
		},
	);

	it.each([
		["Escape", (first: HTMLElement) => key(first, "Escape")],
		["Tab", (first: HTMLElement) => key(first, "Tab")],
		["Reset", () => entries()[0]?.click()],
	])("closes the menu on %s and puts the keyboard back on the header", async (_, leave) => {
		mountBrowser();
		await settle();
		const button = sortButton("Size");
		button.focus();
		button.dispatchEvent(menuRequest());
		await settle();
		const menu = document.querySelector('[role="menu"]') as HTMLElement;
		leave(menu.querySelector('[role="menuitemcheckbox"]') as HTMLElement);
		await settle();
		expect(document.querySelector('[role="menu"]')).toBeNull();
		expect(document.activeElement).toBe(button);
	});

	it("moves in the menu with the arrows, closes it on Tab, and on a press elsewhere", async () => {
		mountBrowser();
		await settle();
		const open = async (): Promise<HTMLElement[]> => {
			sortButton("Size").focus();
			sortButton("Size").dispatchEvent(menuRequest());
			await settle();
			return [...document.querySelectorAll<HTMLElement>('[role^="menuitem"]')];
		};
		let items = await open();
		expect(document.activeElement).toBe(items[0]);
		const menu = document.querySelector('[role="menu"]') as HTMLElement;
		key(items[0] as HTMLElement, "ArrowDown");
		expect(document.activeElement?.textContent).toContain("Modified");
		key(items[1] as HTMLElement, "End");
		expect(document.activeElement?.textContent).toContain("Reset columns");
		key(items[4] as HTMLElement, "ArrowDown");
		expect(document.activeElement).toBe(items[0]);
		key(items[0] as HTMLElement, "ArrowUp");
		expect(document.activeElement?.textContent).toContain("Reset columns");
		key(menu, "Tab");
		await settle();
		expect(document.querySelector('[role="menu"]')).toBeNull();
		expect(document.activeElement).toBe(sortButton("Size"));
		items = await open();
		expect(items).toHaveLength(5);
		document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
		await settle();
		expect(document.querySelector('[role="menu"]')).toBeNull();
	});

	it("resets the columns and their widths from the menu", async () => {
		useConfigStore().uiConfig = {
			onChannelDead: "readonly",
			layout: { ...DEFAULT_LAYOUT_CONFIG, filesColumns: "mode", filesSizeWidth: 200 },
		};
		mountBrowser();
		await settle();
		header("Size").dispatchEvent(menuRequest());
		await settle();
		const reset = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
			(el) => el.textContent?.trim() === "Reset columns",
		) as HTMLElement;
		reset.click();
		await settle();
		// One request holds the columns and the four widths, so a failure undoes them together.
		expect(saved()).toEqual([
			{
				layout: {
					filesColumns: "size,modified,mode,owner",
					filesSizeWidth: 52,
					filesModifiedWidth: 64,
					filesModeWidth: 70,
					filesOwnerWidth: 80,
				},
			},
		]);
		expect(useConfigStore().uiConfig.layout).toMatchObject({
			filesColumns: "size,modified,mode,owner",
			filesSizeWidth: 52,
		});
		expect(document.querySelector('[role="menu"]')).toBeNull();
	});
});

describe("the actions' menu and the new folder's field (#1378)", () => {
	const pickers = window as unknown as Record<string, unknown>;
	let toasts: () => string[];

	beforeEach(() => {
		useFilesPanelStore().browse(A, "/home/pi");
		useAuthStore().clientId = "ME";
		useWriteLockStore().handleWriteLock(A, "ME");
		toasts = () => useToastStore().messages.map((each) => each.text);
	});
	afterEach(() => {
		delete pickers.showOpenFilePicker;
		delete pickers.showDirectoryPicker;
	});

	async function openUpload(): Promise<HTMLElement[]> {
		uploadButton().focus();
		uploadButton().click();
		await settle();
		return entries();
	}

	it("opens on Files… by a click and Down, and Escape gives the keyboard back to Upload", async () => {
		mountBrowser();
		await settle();
		// Enter and Space click a button by themselves.
		expect(uploadButton().tagName).toBe("BUTTON");
		expect(uploadButton().getAttribute("aria-haspopup")).toBe("menu");
		for (const open of [() => uploadButton().click(), () => key(uploadButton(), "ArrowDown")]) {
			uploadButton().focus();
			expect(uploadButton().getAttribute("aria-expanded")).toBe("false");
			open();
			await settle();
			expect(entries().map((el) => el.textContent?.trim())).toEqual(["Files…", "Folder…"]);
			expect(document.activeElement).toBe(entries()[0]);
			expect(uploadButton().getAttribute("aria-expanded")).toBe("true");
			key(entries()[0] as HTMLElement, "Escape");
			await settle();
			expect(menu()).toBeNull();
			expect(document.activeElement).toBe(uploadButton());
		}
	});

	it("opens each its own picker once, for the folder shown, the keyboard back on Upload before", async () => {
		const at: (Element | null)[] = [];
		const close = async (): Promise<never> => {
			at.push(document.activeElement);
			throw new DOMException("closed", "AbortError");
		};
		const files = vi.fn(() => close());
		const directory = vi.fn(() => close());
		Object.assign(pickers, { showOpenFilePicker: files, showDirectoryPicker: directory });
		const pick = vi.spyOn(useTransfersStore(), "pickAndUpload");
		mountBrowser();
		await settle();
		// Another folder than the one the panel opened on.
		key(rowEl("logs"), "s");
		key(rowEl("src"), "Enter");
		await settle();
		(await openUpload())[0]?.click();
		await settle();
		expect([files.mock.calls.length, directory.mock.calls.length]).toEqual([1, 0]);
		expect(document.activeElement).toBe(uploadButton());
		(await openUpload())[1]?.click();
		await settle();
		expect([files.mock.calls.length, directory.mock.calls.length]).toEqual([1, 1]);
		const where = { channelId: A, paneId: null, dir: "/home/pi/src", place: "panel" };
		expect(pick.mock.calls).toEqual([
			["files", where],
			["folder", where],
		]);
		expect(at).toEqual([uploadButton(), uploadButton()]);
		// Closed without a choice: nothing said, no card, the keyboard where it was.
		expect(toasts()).toEqual([]);
		expect(useTransfersStore().pending).toBeNull();
		expect(menu()).toBeNull();
		expect(document.activeElement).toBe(uploadButton());
	});

	it.each([
		["Files…", 0],
		["Folder…", 1],
	])("says %s's picker that fails, starts nothing, and opens again at once", async (_, at) => {
		const refuse = async () => {
			throw new Error("blocked by a policy");
		};
		Object.assign(pickers, { showOpenFilePicker: refuse, showDirectoryPicker: refuse });
		const { wire } = hub();
		mountBrowser();
		await settle();
		(await openUpload())[at]?.click();
		await settle();
		expect(toasts()).toHaveLength(1);
		expect(toasts()[0]).toContain("blocked by a policy");
		expect(wire).toEqual([]);
		expect(useTransfersStore().pending).toBeNull();
		expect(document.activeElement).toBe(uploadButton());
		expect(await openUpload()).toHaveLength(2);
	});

	it.each([
		["leaves the keyboard on Upload when the files' upload starts at once", 0, false],
		["leaves the keyboard on Upload when the folder's upload starts at once", 1, false],
		["leaves the keyboard to the card that asks first for files", 0, true],
		["leaves the keyboard to the card that asks first for a folder", 1, true],
	])("%s", async (_, at, confirm) => {
		const transfers = useTransfersStore();
		useChannelsStore().registerChannelHost(A, "H");
		const picked = {
			kind: "file",
			name: "a.txt",
			getFile: async () => new File(["abc"], "a.txt", { lastModified: 1 }),
		};
		pickers.showOpenFilePicker = async () => [picked];
		pickers.showDirectoryPicker = async () => ({
			kind: "directory",
			name: "site",
			async *values() {
				yield picked;
			},
		});
		const { wire, hear } = hub();
		transfers.setTerminalSettings(A, {
			drop: null,
			confirmDrop: confirm,
			onConflict: "ask",
			ended: false,
		});
		mountBrowser();
		await settle();
		(await openUpload())[at]?.click();
		if (confirm) {
			await vi.waitFor(() => expect(transfers.pending?.phase).toBe("ready"));
			await settle();
			expect(wire).toEqual([]);
			expect(root.querySelector('[role="menu"], [data-files-upload]')).not.toBe(
				document.activeElement,
			);
			expect(document.activeElement?.textContent?.trim()).toBe("Upload");
			expect(document.activeElement?.closest('[role="dialog"]')).not.toBeNull();
		} else {
			await vi.waitFor(() =>
				expect(wire.filter((msg) => msg.type === "TRANSFER_START")).toHaveLength(1),
			);
			const start = wire.find((msg) => msg.type === "TRANSFER_START");
			hear({
				type: "TRANSFER_ACCEPTED",
				requestId: start?.type === "TRANSFER_START" ? start.requestId : "",
				transferId: "T1",
				channelId: A,
				hostId: "H",
				dir: "/home/pi",
				joined: false,
				items: [{ itemId: 0, state: "queued" }],
				folderConflicts: [],
			});
			await vi.waitFor(() => expect(transfers.uploads).toHaveLength(1));
			await settle();
			expect(document.activeElement).toBe(uploadButton());
		}
	});

	it.each([
		["Files…", 0],
		["Folder…", 1],
	])(
		"closes the menu when the write lock goes, and %s pressed before opens nothing",
		async (_, at) => {
			const picker = vi.fn(async () => []);
			Object.assign(pickers, { showOpenFilePicker: picker, showDirectoryPicker: picker });
			const { props } = mountBrowser();
			await settle();
			const pressed = (await openUpload())[at];
			useWriteLockStore().handleWriteLock(A, "SOMEONE-ELSE");
			props.writer = false;
			// Before the window has drawn that the lock is gone.
			pressed?.click();
			await settle();
			expect(picker).not.toHaveBeenCalled();
			expect(menu()).toBeNull();
			useWriteLockStore().handleWriteLock(A, "ME");
			props.writer = true;
			await settle();
			await openUpload();
			expect(menu()).not.toBeNull();
			props.writer = false;
			await settle();
			expect(menu()).toBeNull();
		},
	);

	it.each([
		["Upload", () => uploadButton().click()],
		[
			"the columns",
			() =>
				root
					.querySelector('[data-sort="size"]')
					?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })),
		],
	])("closes the menu of %s when a refresh fails", async (_, open) => {
		mountBrowser();
		await settle();
		open();
		await settle();
		expect(openMenus()).toHaveLength(1);
		mocks.listHostFiles.mockResolvedValue({ ok: false, code: "TIMEOUT", message: "too long" });
		root.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')?.click();
		await settle();
		expect(root.querySelector(".files-failure")?.textContent).toContain("too long");
		expect(openMenus()).toEqual([]);
	});

	it("closes the columns' menu when the folder comes back empty, its headers gone", async () => {
		mountBrowser();
		await settle();
		root
			.querySelector('[data-sort="size"]')
			?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
		await settle();
		expect(openMenus()).toHaveLength(1);
		mocks.listHostFiles.mockResolvedValue({
			ok: true,
			value: { path: "/home/pi", entries: [], truncated: 0 },
		});
		root.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')?.click();
		await settle();
		expect(root.querySelector(".files-head")).toBeNull();
		expect(openMenus()).toEqual([]);
	});

	it("opens one menu at a time: Upload's closes the columns', and the reverse", async () => {
		mountBrowser();
		await settle();
		const columns = () =>
			root
				.querySelector('[data-sort="size"]')
				?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
		columns();
		await settle();
		expect(openMenus().map((el) => el.getAttribute("aria-label"))).toEqual(["Columns"]);
		uploadButton().click();
		await settle();
		expect(openMenus().map((el) => el.getAttribute("aria-label"))).toEqual(["Upload"]);
		expect(menu()?.contains(document.activeElement)).toBe(true);
		columns();
		await settle();
		expect(openMenus().map((el) => el.getAttribute("aria-label"))).toEqual(["Columns"]);
		expect(menu()?.contains(document.activeElement)).toBe(true);
	});

	it("disables Upload and New folder before a folder is listed", async () => {
		mocks.listHostFiles.mockReturnValue(new Promise(() => undefined));
		mountBrowser();
		await settle();
		expect(uploadButton().disabled).toBe(true);
		expect(newFolderButton().disabled).toBe(true);
	});

	const nameField = (): HTMLInputElement =>
		root.querySelector('input[aria-label="New folder name"]') as HTMLInputElement;

	it("names a folder in the row's place: Cancel, then Create, which makes it", async () => {
		mocks.createHostFolder.mockImplementation(async () => {
			const listed = [folder("logs"), folder("new"), file("notes.md")];
			mocks.listHostFiles.mockResolvedValue({
				ok: true,
				value: { path: "/home/pi", entries: listed, truncated: 0 },
			});
			return { ok: true, value: { path: "/home/pi/new" } };
		});
		mountBrowser();
		await settle();
		newFolderButton().click();
		await settle();
		expect(document.activeElement).toBe(nameField());
		const buttons = [...root.querySelectorAll<HTMLButtonElement>(".files-actions button")];
		expect(buttons.map((b) => b.textContent?.trim())).toEqual(["Cancel", "Create"]);
		expect(buttons.map((b) => b.classList.contains("app-button--main"))).toEqual([false, true]);
		nameField().value = "new";
		nameField().dispatchEvent(new Event("input"));
		buttons[1]?.click();
		await settle();
		expect(mocks.createHostFolder.mock.calls).toEqual([[A, "/home/pi/new"]]);
		expect(nameField()).toBeNull();
		expect(document.activeElement).toBe(rowEl("new"));
	});

	it.each([
		["Escape", () => key(nameField(), "Escape")],
		["Cancel", () => root.querySelector<HTMLButtonElement>(".files-actions button")?.click()],
	])("leaves the field on %s, the keyboard on New folder when it can take it", async (_, leave) => {
		const { props } = mountBrowser();
		await settle();
		newFolderButton().click();
		await settle();
		leave();
		await settle();
		expect(nameField()).toBeNull();
		expect(uploadButton()).not.toBeNull();
		expect(document.activeElement).toBe(newFolderButton());
		newFolderButton().click();
		await settle();
		props.writer = false;
		await settle();
		const focus = vi.spyOn(HTMLButtonElement.prototype, "focus");
		try {
			leave();
			await settle();
			expect(newFolderButton().disabled).toBe(true);
			expect(focus).not.toHaveBeenCalled();
		} finally {
			focus.mockRestore();
		}
		expect(mocks.createHostFolder).not.toHaveBeenCalled();
	});

	const createButton = (): HTMLButtonElement =>
		root.querySelectorAll<HTMLButtonElement>(".files-actions button")[1] as HTMLButtonElement;
	/** The field open with `name` typed. */
	async function typeName(name: string): Promise<void> {
		newFolderButton().click();
		await settle();
		nameField().value = name;
		nameField().dispatchEvent(new Event("input"));
		await settle();
	}
	const refresh = () =>
		root.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')?.click();

	it.each([
		[
			"the write lock is lost",
			(props: Record<string, unknown>) => {
				props.writer = false;
			},
		],
		[
			"a refresh fails",
			() => {
				mocks.listHostFiles.mockResolvedValue({ ok: false, code: "TIMEOUT", message: "too long" });
				refresh();
			},
		],
	])("creates nothing once %s, and keeps the name typed", async (_, lose) => {
		const { props } = mountBrowser();
		await settle();
		await typeName("new");
		expect(createButton().disabled).toBe(false);
		lose(props);
		await settle();
		expect(createButton().disabled).toBe(true);
		key(nameField(), "Enter");
		await settle();
		expect(mocks.createHostFolder).not.toHaveBeenCalled();
		expect(nameField().value).toBe("new");
	});

	it("leaves Enter and Escape to a text still being composed", async () => {
		mountBrowser();
		await settle();
		await typeName("に");
		key(nameField(), "Enter", { isComposing: true });
		key(nameField(), "Escape", { isComposing: true });
		await settle();
		expect(mocks.createHostFolder).not.toHaveBeenCalled();
		expect(nameField().value).toBe("に");
		key(nameField(), "Escape");
		await settle();
		key(rowEl("src"), "F2");
		await settle();
		const path = root.querySelector('input[aria-label="Path"]') as HTMLInputElement;
		path.value = "/srv/app";
		path.dispatchEvent(new Event("input"));
		key(path, "Enter", { isComposing: true });
		await settle();
		expect(lastListed()).toEqual([A, "/home/pi", false]);
		key(path, "Enter");
		await settle();
		expect(lastListed()).toEqual([A, "/srv/app", false]);
	});

	it.each([
		["made", { ok: true, value: { path: "/home/pi/logs" } } as const],
		["refused", { ok: false, code: "EXISTS", message: "It exists" } as const],
	])("leaves the field opened since alone when the first folder is %s", async (_, made) => {
		let answer: (value: FilesAnswer<{ path: string }>) => void = () => undefined;
		mocks.createHostFolder.mockReturnValue(
			new Promise((resolve) => {
				answer = resolve;
			}),
		);
		mountBrowser();
		await settle();
		await typeName("logs");
		createButton().click();
		await settle();
		root.querySelector<HTMLButtonElement>(".files-actions button")?.click();
		await settle();
		await typeName("second");
		answer(made);
		await settle();
		expect(nameField().value).toBe("second");
		expect(document.activeElement).toBe(nameField());
		expect(root.querySelector(".files-actions [role=alert]")).toBeNull();
	});

	it("keeps the keyboard for the folder made in its own parent, not one of the same name elsewhere", async () => {
		mocks.createHostFolder.mockImplementation(async () => {
			mocks.listHostFiles.mockResolvedValue({ ok: false, code: "TIMEOUT", message: "too long" });
			return { ok: true, value: { path: "/home/pi/lasterm" } };
		});
		mountBrowser();
		await settle();
		await typeName("lasterm");
		createButton().click();
		await settle();
		expect(root.querySelector(".files-failure")).not.toBeNull();
		// /home/pi/src has a "lasterm" too, second to nothing but not asked for.
		mocks.listHostFiles.mockResolvedValue({
			ok: true,
			value: { path: "/home/pi/src", entries: [folder("a"), folder("lasterm")], truncated: 0 },
		});
		useFilesPanelStore().browse(A, "/home/pi/src");
		await settle();
		expect(rows()).toEqual(["a", "lasterm"]);
		expect(document.activeElement).not.toBe(rowEl("lasterm"));
	});

	it("follows the folder made to the path it was made in, whatever is asked for meanwhile", async () => {
		const at = (path: string, entries: ReturnType<typeof folder>[]) =>
			({ ok: true, value: { path, entries, truncated: 0 } }) as const;
		mountBrowser();
		await settle();
		// /srv is asked for and not answered yet: the folder is made in the one still shown.
		mocks.listHostFiles.mockReturnValue(new Promise(() => undefined));
		useFilesPanelStore().browse(A, "/srv");
		await settle();
		mocks.createHostFolder.mockImplementation(async () => {
			mocks.listHostFiles.mockResolvedValue(at("/srv", [folder("a"), folder("notes")]));
			return { ok: true, value: { path: "/home/pi/notes" } };
		});
		await typeName("notes");
		createButton().click();
		await settle();
		expect(mocks.createHostFolder).toHaveBeenCalledExactlyOnceWith(A, "/home/pi/notes");
		expect(rows()).toEqual(["a", "notes"]);
		expect(document.activeElement).not.toBe(rowEl("notes"));
		// Another name of the folder shown answers with its one path.
		mocks.createHostFolder.mockImplementation(async () => {
			mocks.listHostFiles.mockResolvedValue(at("/srv", [folder("a"), folder("new")]));
			return { ok: true, value: { path: "/srv/new" } };
		});
		useFilesPanelStore().browse(A, "/srv/");
		await settle();
		await typeName("new");
		createButton().click();
		await settle();
		expect(document.activeElement).toBe(rowEl("new"));
	});

	it("creates nothing once the lock has gone, before the panel is drawn again", async () => {
		mountBrowser();
		await settle();
		await typeName("new");
		useWriteLockStore().handleWriteLock(A, "ANOTHER");
		createButton().click();
		await settle();
		expect(mocks.createHostFolder).not.toHaveBeenCalled();
	});

	it("keeps the folder listed since when a connection asked before is refused", async () => {
		const listed = await mocks.listHostFiles(A, undefined, false);
		mocks.listHostFiles.mockResolvedValue({ ok: false, code: "HOST_NOT_CONNECTED", message: "x" });
		let refuse: (value: never) => void = () => undefined;
		vi.spyOn(useHostsStore(), "connectHost").mockReturnValue(
			new Promise((resolve) => {
				refuse = resolve;
			}) as never,
		);
		mountBrowser();
		await settle();
		const press = (name: string) =>
			[...root.querySelectorAll<HTMLButtonElement>(".files-failure button")]
				.find((el) => el.textContent?.trim() === name)
				?.click();
		press("Connect");
		mocks.listHostFiles.mockResolvedValue(listed);
		press("Retry");
		await settle();
		const shown = rows();
		expect(shown.length).toBeGreaterThan(0);
		refuse({
			ok: false,
			status: 504,
			body: { error: { code: "TIMEOUT", message: "late" } },
		} as never);
		await settle();
		expect(root.querySelector(".files-failure")).toBeNull();
		expect(rows()).toEqual(shown);
	});

	it.each([
		["F2", () => key(rowEl("src"), "F2")],
		["Ctrl+L", () => key(rowEl("src"), "l", { ctrlKey: true })],
		[
			"a double click",
			() =>
				root
					.querySelector(".files-crumbs")
					?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })),
		],
	])("turns the path into a field on %s", async (_, ask) => {
		mountBrowser();
		await settle();
		ask();
		await settle();
		const field = root.querySelector<HTMLInputElement>('input[aria-label="Path"]');
		expect(field?.value).toBe("/home/pi");
		expect(document.activeElement).toBe(field);
	});
});

describe("an upload into the folder shown (#1481)", () => {
	const HOUR = 3_600_000;
	/** What the folder shown holds on the host, by name: its size. */
	let onHost: Map<string, number>;
	let link: ReturnType<typeof hub>;

	beforeEach(() => {
		onHost = new Map([
			["a.txt", 1],
			["b.txt", 2],
			["d.txt", 4],
		]);
		mocks.listHostFiles.mockImplementation(async (_channel, path) => ({
			ok: true,
			value: {
				path: path ?? "/srv/drop",
				entries: [...onHost].map(([name, size]) =>
					name.endsWith("/") ? folder(name.slice(0, -1)) : { ...file(name), size },
				),
				truncated: 0,
			},
		}));
		useFilesPanelStore().browse(A, "/srv/app");
		useChannelsStore().registerChannelHost(A, "H");
		useAuthStore().clientId = "ME";
		useWriteLockStore().handleWriteLock(A, "ME");
		link = hub();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	/** Drops `paths` ("photos/" is a folder) into `dir`, which the hub takes as the upload `id`. */
	async function drop(
		paths: readonly string[],
		{ id = "T1", dir = "/srv/app", hostId = "H" } = {},
	): Promise<{ say: (states: Record<string, UploadItemView["state"]>) => Promise<void> }> {
		const items = paths.map((path, itemId) => ({
			item_id: itemId,
			rel_path: path.replace(/\/$/, ""),
			kind: path.endsWith("/") ? "dir" : "file",
			size: 10,
			state: "queued",
			acked: 0,
		}));
		const states = new Map(paths.map((path) => [path, "queued" as UploadItemView["state"]]));
		const totals = () => {
			const count: Record<string, number> = {};
			for (const [path, state] of states)
				if (!path.endsWith("/")) count[state] = (count[state] ?? 0) + 1;
			const files = paths.filter((path) => !path.endsWith("/")).length;
			return { files, bytes: 10 * files, acked: 0, states: count };
		};
		const progress = (changed: readonly string[]) =>
			link.hear({
				type: "TRANSFER_PROGRESS",
				transferId: id,
				channelId: A,
				items: changed.map((path) => ({
					itemId: paths.indexOf(path),
					state: states.get(path) ?? "queued",
				})),
				folders: [],
				totals: totals(),
			});
		mocks.hubFetch.mockResolvedValueOnce(
			new Response(
				JSON.stringify({
					channel_id: A,
					host_id: hostId,
					dir,
					state: "running",
					totals: totals(),
					items,
				}),
			),
		);
		// Another window of the same person sends it: this one reads it, then follows it.
		progress([]);
		await vi.waitFor(() =>
			expect(useTransfersStore().uploads.some((upload) => upload.id === id)).toBe(true),
		);
		await settle();
		return {
			say: async (changes) => {
				for (const [path, state] of Object.entries(changes)) states.set(path, state);
				progress(Object.keys(changes));
				await settle();
			},
		};
	}

	const sizes = (): Record<string, string> =>
		Object.fromEntries(
			[...root.querySelectorAll(".files-row")].map((row) => [
				row.querySelector(".files-row__name")?.textContent ?? "",
				row.querySelector(".files-row__size")?.textContent ?? "",
			]),
		);
	const listings = (): number => mocks.listHostFiles.mock.calls.length;
	/** The browser mounted, its first listing answered and forgotten; time stands still. */
	async function shown(overrides: Record<string, unknown> = {}): Promise<Mounted> {
		const mounted = mountBrowser({ followByDefault: false, ...overrides });
		await settle();
		mocks.listHostFiles.mockClear();
		return mounted;
	}

	it("shows the files picked in the panel, one replaced and one new, once they are placed", async () => {
		const pickers = window as unknown as Record<string, unknown>;
		onTestFinished(() => {
			delete pickers.showOpenFilePicker;
		});
		pickers.showOpenFilePicker = async () =>
			["a.txt", "c.txt"].map((name) => ({
				kind: "file",
				name,
				getFile: async () => new File(["abc"], name, { lastModified: 1 }),
			}));
		useTransfersStore().setTerminalSettings(A, {
			drop: null,
			confirmDrop: false,
			onConflict: "replace",
			ended: false,
		});
		await shown();
		expect(sizes()).toEqual({ "a.txt": "1 B", "b.txt": "2 B", "d.txt": "4 B" });
		uploadButton().click();
		await settle();
		entries()[0]?.click();
		await vi.waitFor(() => expect(link.wire.map((msg) => msg.type)).toContain("TRANSFER_START"));
		const start = link.wire.find((msg) => msg.type === "TRANSFER_START");
		link.hear({
			type: "TRANSFER_ACCEPTED",
			requestId: start?.type === "TRANSFER_START" ? start.requestId : "",
			transferId: "T1",
			channelId: A,
			hostId: "H",
			dir: "/srv/app",
			joined: false,
			items: [0, 1].map((itemId) => ({ itemId, state: "queued" })),
			folderConflicts: [],
		});
		await vi.waitFor(() => expect(useTransfersStore().uploads).toHaveLength(1));
		await settle();
		vi.useFakeTimers();
		const said = async (states: Record<string, number>, ...placed: number[]) => {
			link.hear({
				type: "TRANSFER_PROGRESS",
				transferId: "T1",
				channelId: A,
				items: placed.map((itemId) => ({ itemId, state: "placed" })),
				folders: [],
				totals: { files: 2, bytes: 6, acked: 6, states },
			});
			await settle();
		};
		onHost.set("a.txt", 30);
		await said({ placed: 1, queued: 1 }, 0);
		await vi.advanceTimersByTimeAsync(100);
		onHost.set("c.txt", 3);
		await said({ placed: 2 }, 1);
		expect(sizes()).toEqual({ "a.txt": "30 B", "b.txt": "2 B", "c.txt": "3 B", "d.txt": "4 B" });
		await vi.advanceTimersByTimeAsync(HOUR);
		expect(listings()).toBe(1);
	});

	it("lists a long upload at most every three seconds, then once at its end", async () => {
		await shown();
		const names = Array.from({ length: 200 }, (_, i) => `${i}.bin`);
		const { say } = await drop(names);
		vi.useFakeTimers();
		// A file every 100 ms, for 20 s.
		for (const [i, name] of names.entries()) {
			onHost.set(name, i);
			await say({ [name]: "placed" });
			if (i === 60) expect(rows().length).toBeGreaterThan(20);
			await vi.advanceTimersByTimeAsync(100);
		}
		// The 200 files, the three that were there, and the headers.
		expect(root.querySelector(".files-grid")?.getAttribute("aria-rowcount")).toBe("204");
		expect(listings()).toBeGreaterThanOrEqual(5);
		expect(listings()).toBeLessThanOrEqual(8);
		const before = listings();
		await vi.advanceTimersByTimeAsync(HOUR);
		expect(listings()).toBe(before);
	});

	it("waits for a slow host's answer before it asks again, and shows each one", async () => {
		await shown();
		let asking = 0;
		let most = 0;
		const answer = mocks.listHostFiles.getMockImplementation();
		mocks.listHostFiles.mockImplementation(async (...asked) => {
			most = Math.max(most, ++asking);
			const now = await answer?.(...asked);
			await new Promise((resolve) => setTimeout(resolve, 4_000));
			asking--;
			return now as FilesAnswer<FileListingView>;
		});
		const names = Array.from({ length: 40 }, (_, i) => `${i}.bin`);
		const { say } = await drop(names);
		vi.useFakeTimers();
		for (const name of names) {
			onHost.set(name, 1);
			await say({ [name]: "placed" });
			await vi.advanceTimersByTimeAsync(500);
			if (name === "20.bin") expect(rows()).toContain("0.bin");
		}
		await vi.advanceTimersByTimeAsync(10_000);
		expect(most).toBe(1);
		expect(rows()).toContain("39.bin");
	});

	it("shows a folder uploaded as soon as it is there, and again at the end, whatever it holds", async () => {
		await shown();
		const inside = Array.from({ length: 50 }, (_, i) => `photos/${i}.jpg`);
		const { say } = await drop(["photos/", ...inside]);
		vi.useFakeTimers();
		onHost.set("photos/", 0);
		await say({ "photos/": "placed" });
		for (const path of inside.slice(1)) {
			await say({ [path]: "placed" });
			await vi.advanceTimersByTimeAsync(1_000);
		}
		expect(rows()).toContain("photos");
		expect(listings()).toBe(1);
		await say({ [inside[0] ?? ""]: "placed" });
		expect(listings()).toBe(2);
	});

	it.each([
		["a folder of the upload", "linux", "/srv", "app/", "app/new.txt", "/srv/app"],
		[
			"a Windows folder spelled otherwise",
			"windows",
			"c:\\Data",
			"Sub/",
			"Sub/new.txt",
			"C:\\data\\sub",
		],
	])("lists %s that is shown", async (_, hostOs, dir, top, path, at) => {
		useFilesPanelStore().browse(A, at);
		await shown({ hostOs });
		const { say } = await drop([top, path], { dir });
		await say({ [top]: "placed" });
		expect(listings()).toBe(0);
		onHost.set("new.txt", 1);
		await say({ [path]: "placed" });
		expect(listings()).toBe(1);
		expect(rows()).toContain("new.txt");
	});

	it.each([
		["into another folder", { dir: "/srv/apple" }],
		["into the folder above", { dir: "/srv" }],
		["on another host", { hostId: "OTHER" }],
	])("lists nothing for an upload %s", async (_, where) => {
		await shown();
		const { say } = await drop(["new.txt"], where);
		vi.useFakeTimers();
		await say({ "new.txt": "placed" });
		await vi.advanceTimersByTimeAsync(HOUR);
		expect(listings()).toBe(0);
	});

	it("leaves three seconds between two listings, then lists at once when the last file fails", async () => {
		await shown();
		const { say } = await drop(["1", "2", "3"]);
		vi.useFakeTimers();
		onHost.set("1", 1);
		await say({ "1": "placed", "2": "sending" });
		await vi.advanceTimersByTimeAsync(2_990);
		expect(listings()).toBe(0);
		await vi.advanceTimersByTimeAsync(20);
		expect(listings()).toBe(1);
		// Still moving, whatever the step it is at.
		await say({ "2": "placed", "3": "sending" });
		await vi.advanceTimersByTimeAsync(1_000);
		await say({ "3": "verifying" });
		await vi.advanceTimersByTimeAsync(1_000);
		expect(listings()).toBe(1);
		onHost.set("2", 1);
		await say({ "3": "failed" });
		expect(listings()).toBe(2);
		expect(rows()).toContain("2");
		await vi.advanceTimersByTimeAsync(HOUR);
		expect(listings()).toBe(2);
	});

	it("lists nothing for a folder of the upload beside the one shown", async () => {
		await shown();
		const { say } = await drop(["app/", "app2/", "app2/new.txt", "app/late.txt"], { dir: "/srv" });
		vi.useFakeTimers();
		await say({ "app2/": "placed", "app2/new.txt": "placed" });
		await vi.advanceTimersByTimeAsync(HOUR);
		expect(listings()).toBe(0);
	});

	it.each([
		["files first", ["photos/raw/a.jpg", "photos/raw/", "photos/"], "raw (1)"],
		["folders first", ["photos/", "photos/raw/", "photos/raw/a.jpg"], "raw (1)"],
		["the outer one alone", ["photos/", "photos/raw/", "photos/raw/a.jpg"], "raw"],
	])("follows a folder the upload placed under another name: %s", async (_, sent, inner) => {
		useFilesPanelStore().browse(A, `/srv/photos (1)/${inner}`);
		await shown();
		await drop(sent, { dir: "/srv" });
		const progress = (items: object[], states: Record<string, number>) =>
			link.hear({
				type: "TRANSFER_PROGRESS",
				transferId: "T1",
				channelId: A,
				items,
				folders: [],
				totals: { files: 1, bytes: 10, acked: 0, states },
			} as unknown as ProtocolMessage);
		const placed = (path: string, finalName?: string) => ({
			itemId: sent.indexOf(path),
			state: "placed",
			...(finalName === undefined ? {} : { finalName }),
		});
		const raw = inner === "raw" ? placed("photos/raw/") : placed("photos/raw/", inner);
		progress([placed("photos/", "photos (1)"), raw], { queued: 1 });
		await settle();
		expect(listings()).toBe(0);
		onHost.set("a.jpg", 1);
		progress([placed("photos/raw/a.jpg")], { placed: 1 });
		await settle();
		expect(rows()).toContain("a.jpg");
	});

	it("lists again what an upload placed while the folder was being opened", async () => {
		await shown();
		const { say } = await drop(["late.txt"], { dir: "/srv/new" });
		const answer = mocks.listHostFiles.getMockImplementation();
		let reply: () => void = () => undefined;
		mocks.listHostFiles.mockImplementationOnce(async (...asked) => {
			const before = await answer?.(...asked);
			await new Promise<void>((resolve) => {
				reply = resolve;
			});
			return before as FilesAnswer<FileListingView>;
		});
		useFilesPanelStore().browse(A, "/srv/new/");
		await settle();
		onHost.set("late.txt", 1);
		await say({ "late.txt": "placed" });
		expect(listings()).toBe(1);
		reply();
		await settle();
		expect(listings()).toBe(2);
		expect(rows()).toContain("late.txt");
	});

	it("shows an upload that ended while this window was reading it", async () => {
		await shown();
		const items = [
			{ item_id: 0, rel_path: "tiny.txt", kind: "file", size: 1, state: "sending", acked: 0 },
		];
		const totals = (states: Record<string, number>) => ({ files: 1, bytes: 1, acked: 0, states });
		let describe: (answer: Response) => void = () => undefined;
		mocks.hubFetch.mockReturnValueOnce(
			new Promise<Response>((resolve) => {
				describe = resolve;
			}),
		);
		const about = { transferId: "T9", channelId: A };
		const progress = (state: string) =>
			link.hear({
				type: "TRANSFER_PROGRESS",
				...about,
				items: [{ itemId: 0, state }],
				folders: [],
				totals: totals({ [state]: 1 }),
			} as unknown as ProtocolMessage);
		progress("sending");
		onHost.set("tiny.txt", 1);
		progress("placed");
		link.hear({ type: "TRANSFER_DONE", ...about, totals: totals({ placed: 1 }) } as never);
		const body = { channel_id: A, host_id: "H", dir: "/srv/app", state: "running" };
		describe(new Response(JSON.stringify({ ...body, totals: totals({ sending: 1 }), items })));
		await vi.waitFor(() => expect(useTransfersStore().uploads).toHaveLength(1));
		await settle();
		expect(useTransfersStore().uploads[0]?.totals.states).toEqual({ placed: 1 });
		expect(useTransfersStore().uploads[0]).toMatchObject({ done: true });
		expect(rows()).toContain("tiny.txt");
	});

	it("does not keep an upload discarded while this window was reading it", async () => {
		await shown();
		let describe: (answer: Response) => void = () => undefined;
		mocks.hubFetch.mockReturnValueOnce(
			new Promise<Response>((resolve) => {
				describe = resolve;
			}),
		);
		const state = (state: string) =>
			link.hear({ type: "TRANSFER_STATE", transferId: "T9", channelId: A, state } as never);
		state("interrupted");
		state("discarded");
		const totals = { files: 0, bytes: 0, acked: 0, states: {} };
		const body = { channel_id: A, host_id: "H", dir: "/srv/app", state: "interrupted" };
		expect(mocks.hubFetch).toHaveBeenCalled();
		describe(new Response(JSON.stringify({ ...body, totals, items: [] })));
		await settle();
		await settle();
		expect(useTransfersStore().uploads).toHaveLength(0);
	});

	it("asks nothing for the folder left before its next listing was due", async () => {
		await shown();
		const { say } = await drop(["1", "2"]);
		vi.useFakeTimers();
		await say({ "1": "placed" });
		useFilesPanelStore().browse(A, "/srv/other");
		await settle();
		expect(listings()).toBe(1);
		await vi.advanceTimersByTimeAsync(HOUR);
		expect(listings()).toBe(1);
	});

	it("asks no more once the panel is hidden while a listing was failing", async () => {
		await shown();
		let fail: () => void = () => undefined;
		mocks.listHostFiles.mockReturnValueOnce(
			new Promise((resolve) => {
				fail = () => resolve({ ok: false, code: "TIMEOUT", message: "late" });
			}),
		);
		const { say } = await drop(["1"]);
		vi.useFakeTimers();
		await say({ "1": "placed" });
		app?.unmount();
		app = null;
		fail();
		await vi.advanceTimersByTimeAsync(HOUR);
		expect(listings()).toBe(1);
	});

	it("drops this listing's answer once another folder is shown", async () => {
		await shown();
		const answer = mocks.listHostFiles.getMockImplementation();
		let reply: () => void = () => undefined;
		mocks.listHostFiles.mockImplementationOnce(async (...asked) => {
			await new Promise<void>((resolve) => {
				reply = resolve;
			});
			return (await answer?.(...asked)) as FilesAnswer<FileListingView>;
		});
		const { say } = await drop(["c.txt"]);
		await say({ "c.txt": "placed" });
		onHost.clear();
		onHost.set("elsewhere.txt", 1);
		useFilesPanelStore().browse(A, "/srv/other");
		await settle();
		onHost.set("c.txt", 1);
		reply();
		await settle();
		expect(rows()).toEqual(["elsewhere.txt"]);
	});

	it("lists nothing for what fails or is skipped, nor once the panel is hidden", async () => {
		await shown();
		const { say } = await drop(["1", "2", "3", "4"]);
		vi.useFakeTimers();
		await say({ "1": "failed", "2": "skipped" });
		await vi.advanceTimersByTimeAsync(HOUR);
		expect(listings()).toBe(0);
		await say({ "3": "placed" });
		app?.unmount();
		app = null;
		await say({ "4": "placed" });
		await vi.advanceTimersByTimeAsync(HOUR);
		expect(listings()).toBe(0);
	});

	it("keeps the rows drawn, the selection, the keyboard's row and a name being typed", async () => {
		await shown();
		rowEl("b.txt").click();
		rowEl("d.txt").dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
		await settle();
		newFolderButton().click();
		await settle();
		const field = root.querySelector<HTMLInputElement>(".files-actions input");
		if (field === null) throw new Error("no name field");
		field.value = "half a na";
		field.dispatchEvent(new Event("input"));
		let answer: (value: FilesAnswer<FileListingView>) => void = () => undefined;
		mocks.listHostFiles.mockImplementation(
			() =>
				new Promise((resolve) => {
					answer = resolve;
				}),
		);
		const { say } = await drop(["a0.txt"]);
		await say({ "a0.txt": "placed" });
		expect(listings()).toBe(1);
		expect(rows()).toEqual(["a.txt", "b.txt", "d.txt"]);
		answer({
			ok: true,
			value: {
				path: "/srv/app",
				entries: ["a.txt", "a0.txt", "b.txt", "d.txt"].map(file),
				truncated: 0,
			},
		});
		await settle();
		expect(rows()).toEqual(["a.txt", "a0.txt", "b.txt", "d.txt"]);
		const chosen = [...root.querySelectorAll('.files-row[aria-selected="true"]')];
		expect(chosen).toEqual([rowEl("b.txt"), rowEl("d.txt")]);
		expect(root.querySelector('.files-row[tabindex="0"]')).toBe(rowEl("d.txt"));
		expect(document.activeElement).toBe(field);
		expect(field.value).toBe("half a na");
	});

	it("gives the list the keyboard at once when its own path is typed while it is listed again", async () => {
		await shown();
		mocks.listHostFiles.mockReturnValueOnce(new Promise(() => undefined));
		const { say } = await drop(["c.txt"]);
		await say({ "c.txt": "placed" });
		root.querySelector(".files-crumbs")?.dispatchEvent(new MouseEvent("dblclick"));
		await settle();
		const field = root.querySelector<HTMLInputElement>(".files-path-input");
		if (field === null) throw new Error("no path field");
		key(field, "Enter");
		await settle();
		expect(document.activeElement).toBe(rowEl("a.txt"));
	});

	it("puts the keyboard of an empty folder on the first row an upload places", async () => {
		onHost.clear();
		await shown();
		const note = root.querySelector<HTMLElement>(".files-note--empty");
		note?.focus();
		expect(document.activeElement).toBe(note);
		const { say } = await drop(["c.txt"]);
		onHost.set("c.txt", 1);
		await say({ "c.txt": "placed" });
		expect(document.activeElement).toBe(rowEl("c.txt"));
	});

	it("keeps the list as it is when the host does not answer this listing", async () => {
		await shown();
		const late = { ok: false, code: "TIMEOUT", message: "too long" } as const;
		mocks.listHostFiles.mockResolvedValueOnce(late);
		const { say } = await drop(["c.txt", "e.txt"]);
		vi.useFakeTimers();
		onHost.set("c.txt", 1);
		await say({ "c.txt": "placed", "e.txt": "failed" });
		expect(listings()).toBe(1);
		expect(rows()).toEqual(["a.txt", "b.txt", "d.txt"]);
		expect(root.querySelector(".files-failure")).toBeNull();
		// Asked once more, then no longer.
		await vi.advanceTimersByTimeAsync(3_000);
		expect(rows()).toEqual(["a.txt", "b.txt", "c.txt", "d.txt"]);
		mocks.listHostFiles.mockResolvedValue(late);
		await say({ "e.txt": "placed" });
		await vi.advanceTimersByTimeAsync(HOUR);
		expect(listings()).toBe(4);
		expect(rows()).toEqual(["a.txt", "b.txt", "c.txt", "d.txt"]);
	});
});
