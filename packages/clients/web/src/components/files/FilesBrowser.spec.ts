/**
 * The Files part's browser (#836): where it opens, following the terminal's directory (#834)
 * and pausing on any move, "Go there", the fallback folder the hub opens it at when the
 * directory is unknown, hidden files from the settings, the list's keys, and the new folder
 * that only the writer may create.
 */
import { DEFAULT_LAYOUT_CONFIG, type ProtocolMessage } from "@lasterm/shared";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type App, createApp, h, nextTick } from "vue";
import type { IWsClient } from "../../services/ws-client.js";
import { useAuthStore } from "../../stores/auth.js";
import { useConfigStore } from "../../stores/config.js";
import { useDisplayLanguageStore } from "../../stores/display-language.js";
import { useFilesPanelStore } from "../../stores/files-panel.js";
import { useToastStore } from "../../stores/toast.js";
import { useWriteLockStore } from "../../stores/writelock.js";
import type { DownloadsEngine } from "../../utils/desktop-downloads.js";
import type { FileEntryView } from "../../utils/files-panel.js";
import type { FileListingView, FilesAnswer, FolderTree } from "../../utils/host-files.js";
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
	createHostFolder:
		vi.fn<(channelId: string, path: string) => Promise<FilesAnswer<{ path: string }>>>(),
	hubFetch: vi.fn<(input: string | URL, init?: RequestInit) => Promise<Response>>(),
	invoke: vi.fn<(command: string, args?: unknown) => Promise<unknown>>(),
	listen:
		vi.fn<(event: string, handler: (event: { payload: unknown }) => void) => Promise<() => void>>(),
	tauri: false,
}));

vi.mock("../../utils/hub-fetch.js", () => ({ hubFetch: mocks.hubFetch }));
vi.mock("../../utils/tauri-runtime.js", () => ({ isTauriRuntime: () => mocks.tauri }));
vi.mock("../../utils/hub-url.js", () => ({ hubBaseUrl: () => "https://127.0.0.1:4100" }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: mocks.listen }));

vi.mock("../../utils/host-files.js", () => ({
	listHostFiles: mocks.listHostFiles,
	createHostFolder: mocks.createHostFolder,
	readHostTree: mocks.readHostTree,
	HUB_UNREACHABLE: "HUB_UNREACHABLE",
}));

vi.mock("../../utils/desktop-downloads.js", () => ({
	downloadsEngine: (): DownloadsEngine => ({
		offerFolder: async () => ({ id: "D", path: "C:\\Users\\pi\\Downloads" }),
		chooseFolder: async () => null,
		count: async () => ({ id: "N1", taken: [] }),
		start: mocks.start,
	}),
}));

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
	props: Record<string, unknown>;
}

function mountBrowser(overrides: Record<string, unknown> = {}): Mounted {
	const props = {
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
	};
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

function key(target: Element, k: string, init: KeyboardEventInit = {}): void {
	target.dispatchEvent(
		new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init }),
	);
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
		root.querySelector<HTMLButtonElement>(".files-status .files-link")?.click();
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
		root.querySelector<HTMLButtonElement>(".files-status .files-link")?.click();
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
		expect(root.querySelector(".files-card")?.textContent).toContain(
			"raspberrypi is not connected.",
		);
		expect(root.querySelector(".files-card")?.getAttribute("role")).toBe("alert");
		expect(
			[...root.querySelectorAll(".files-card button")].map((b) => b.textContent?.trim()),
		).toEqual(["Connect", "Retry"]);
	});
});

describe("a new folder", () => {
	it("is the writer's: created where the panel is, then listed", async () => {
		useFilesPanelStore().browse(A, "/home/pi");
		mocks.createHostFolder.mockResolvedValue({ ok: true, value: { path: "/home/pi/new" } });
		mountBrowser();
		await settle();
		const create = [...root.querySelectorAll<HTMLButtonElement>(".files-actions button")].find(
			(b) => b.textContent?.includes("New folder"),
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
			(b) => b.textContent?.includes("New folder"),
		) as HTMLButtonElement;
		expect(create.disabled).toBe(true);
		const note = root.querySelector(".files-actions__note") as HTMLElement;
		expect(note.textContent).toContain("Only the writer can upload or create folders here.");
		expect(create.getAttribute("aria-describedby")).toBe(note.id);
		// Nor do the pickers upload for a reader (#837), and they say why the same way.
		for (const label of ["Upload files…", "Upload folder…"]) {
			const button = [...root.querySelectorAll<HTMLButtonElement>(".files-actions button")].find(
				(b) => b.textContent?.includes(label),
			) as HTMLButtonElement;
			expect(button.disabled, label).toBe(true);
			expect(button.getAttribute("aria-describedby")).toBe(note.id);
		}
		// Readers still browse.
		expect(rows()).toEqual(["logs", "src", "notes.md"]);
		note.querySelector<HTMLButtonElement>("button")?.click();
		expect(sent).toEqual([{ type: "WRITE_CLAIM", channelId: A }]);
	});
});

describe("Download… (#840)", () => {
	const downloadButton = (): HTMLButtonElement =>
		[...root.querySelectorAll<HTMLButtonElement>(".files-actions .files-btn")].find((b) =>
			(b.textContent ?? "").includes("Download"),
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
		mocks.invoke.mockReset();
		mocks.listen.mockReset();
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

	it("download a file as a reader: on the desktop, through the save dialog and the shell", async () => {
		mocks.tauri = true;
		showEntries([file("a:b.txt")]);
		mocks.listen.mockResolvedValue(() => {});
		mocks.invoke.mockImplementation(async (command: string) =>
			command === "pick_download_target"
				? { outcome: "chosen", root_id: "R", display: "C:\\Downloads", name: "a_b.txt" }
				: null,
		);
		const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
		mountBrowser({ writer: false });
		await settle();
		rowEl("a:b.txt").click();
		await nextTick();
		downloadButton().click();
		await vi.waitFor(() => expect(mocks.invoke).toHaveBeenCalledTimes(2));
		expect(mocks.invoke.mock.calls[0]).toEqual(["pick_download_target", { name: "a_b.txt" }]);
		const [command, args] = mocks.invoke.mock.calls[1] ?? [];
		expect(command).toBe("download_hub_file_to");
		expect((args as { request: Record<string, unknown> }).request).toMatchObject({
			root_id: "R",
			rel_path: "a_b.txt",
			host_id: "H",
			path: "/srv/drop/a:b.txt",
			port: 4100,
		});
		expect(mocks.hubFetch).not.toHaveBeenCalled();
		platform.mockRestore();
	});

	it("download a file as a reader: each download has its own id, after a reload too", async () => {
		mocks.tauri = true;
		showEntries([file("report.txt")]);
		mocks.listen.mockResolvedValue(() => {});
		mocks.invoke.mockImplementation(async (command: string) =>
			command === "pick_download_target"
				? { outcome: "chosen", root_id: "R", display: "C:Downloads", name: "report.txt" }
				: null,
		);
		const now = vi.spyOn(Date, "now").mockReturnValue(1_732_190_000_000);
		const ids = () =>
			mocks.invoke.mock.calls
				.filter(([command]) => command === "download_hub_file_to")
				.map(([, args]) => (args as { request: { download_id: string } }).request.download_id);
		try {
			mountBrowser({ writer: false });
			await settle();
			rowEl("report.txt").click();
			await nextTick();
			// Two downloads at the same instant.
			downloadButton().click();
			await vi.waitFor(() => expect(ids()).toHaveLength(1));
			downloadButton().click();
			await vi.waitFor(() => expect(ids()).toHaveLength(2));
			// The page reloaded a moment later: its module, and its count, start again.
			now.mockReturnValue(1_732_190_000_001);
			vi.resetModules();
			const reloaded = await import("../../utils/host-download.js");
			await reloaded.downloadHostFile({
				channelId: A,
				hostId: "H",
				path: "/srv/drop/report.txt",
				name: "report.txt",
				windows: false,
			});
			expect(ids()).toHaveLength(3);
			expect(new Set(ids()).size).toBe(3);
		} finally {
			now.mockRestore();
		}
	});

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

	it("keeps the active download and its action when the display language changes", async () => {
		mocks.tauri = true;
		showEntries([file("report.txt")]);
		const handlers = new Map<string, (event: { payload: unknown }) => void>();
		mocks.listen.mockImplementation(
			async (name: string, handler: (event: { payload: unknown }) => void) => {
				handlers.set(name, handler);
				return () => {};
			},
		);
		mocks.invoke.mockImplementation(async (command: string) => {
			if (command === "pick_download_target")
				return { outcome: "chosen", root_id: "R", display: "C:\\Downloads", name: "report.txt" };
			if (command === "get_display_language")
				return {
					document: 1,
					revision: 0,
					preference: "en-US",
					locale: "en-US",
					formatLocale: "en-US",
				};
			if (command === "save_display_language")
				return {
					status: "saved",
					state: {
						document: 1,
						revision: 1,
						preference: "fr",
						locale: "fr",
						formatLocale: "fr-FR",
					},
				};
			return null;
		});
		const language = useDisplayLanguageStore();
		await language.initialize();
		mountBrowser({ writer: false });
		await settle();
		rowEl("report.txt").click();
		await nextTick();
		downloadButton().click();
		await vi.waitFor(() =>
			expect(mocks.invoke.mock.calls.some(([command]) => command === "download_hub_file_to")).toBe(
				true,
			),
		);
		const request = mocks.invoke.mock.calls.find(
			([command]) => command === "download_hub_file_to",
		)?.[1] as {
			request: { download_id: string };
		};
		const id = request.request.download_id;
		const toasts = useToastStore();
		const ended = handlers.get("download-ended");
		handlers.get("download-progress")?.({
			payload: { download_id: id, item_id: "1", written: 1536, total: null },
		});
		expect(toasts.messages.map((m) => m.text)).toEqual(["Downloading report.txt · 1.5 KB"]);
		ended?.({
			payload: { download_id: id, item_id: "2", outcome: "done", final_name: "other.txt" },
		});
		await settle();
		expect(toasts.messages.some((m) => m.text.startsWith("Downloading report.txt"))).toBe(true);
		expect(toasts.messages.some((m) => m.text.startsWith("Saved"))).toBe(false);
		const progress = toasts.messages.find((m) => m.text.startsWith("Downloading report.txt"));
		expect(progress?.action?.label).toBe("Cancel");
		await language.choose("fr");
		expect(toasts.messages.find((m) => m.id === progress?.id)?.action?.label).toBe("Annuler");
		expect(toasts.messages.find((m) => m.id === progress?.id)?.text).toBe(
			"Téléchargement de report.txt · 1,5 Ko",
		);
		ended?.({
			payload: { download_id: id, item_id: "1", outcome: "done", final_name: "report.txt" },
		});
		await settle();
		const saved = toasts.messages.find((m) => m.action?.label === "Afficher dans le dossier");
		expect(saved?.text).toBe("report.txt a été enregistré");
		expect(toasts.messages.some((m) => m.id === progress?.id)).toBe(false);
		expect(saved).toBeDefined();
		toasts.act(saved!.id);
		expect(mocks.invoke).toHaveBeenCalledWith("reveal_downloaded", {
			rootId: "R",
			relPath: "report.txt",
		});
	});

	it("download a file as a reader: on the desktop, events that cannot be heard start nothing", async () => {
		mocks.tauri = true;
		showEntries([file("report.txt")]);
		mocks.listen.mockRejectedValue(new Error("event API gone"));
		mocks.invoke.mockImplementation(async (command: string) =>
			command === "pick_download_target"
				? { outcome: "chosen", root_id: "R", display: "C:\\Downloads", name: "report.txt" }
				: null,
		);
		mountBrowser({ writer: false });
		await settle();
		rowEl("report.txt").click();
		await nextTick();
		downloadButton().click();
		await vi.waitFor(() => expect(document.querySelector('[role="alert"]')).not.toBeNull());
		expect(document.querySelector('[role="alert"]')?.textContent).toContain("event API gone");
		const toasts = useToastStore();
		expect(toasts.messages.some((m) => m.text.startsWith("Downloading"))).toBe(false);
		const commands = mocks.invoke.mock.calls.map(([command]) => command);
		expect(commands).not.toContain("download_hub_file_to");
	});

	it("download a file as a reader: a Cancel during the setup starts nothing", async () => {
		mocks.tauri = true;
		showEntries([file("report.txt")]);
		let release: () => void = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		mocks.listen.mockImplementationOnce(async () => {
			await held;
			return () => {};
		});
		mocks.listen.mockResolvedValue(() => {});
		mocks.invoke.mockImplementation(async (command: string) =>
			command === "pick_download_target"
				? { outcome: "chosen", root_id: "R", display: "C:\\Downloads", name: "report.txt" }
				: null,
		);
		mountBrowser({ writer: false });
		await settle();
		rowEl("report.txt").click();
		await nextTick();
		downloadButton().click();
		await vi.waitFor(() => expect(mocks.listen).toHaveBeenCalledTimes(1));
		const toasts = useToastStore();
		const toast = toasts.messages.find((m) => m.text.startsWith("Downloading report.txt"));
		expect(toast?.action?.label).toBe("Cancel");
		toasts.act(toast?.id ?? -1);
		release();
		await vi.waitFor(() =>
			expect(toasts.messages.some((m) => m.text.startsWith("Downloading"))).toBe(false),
		);
		await settle();
		const commands = mocks.invoke.mock.calls.map(([command]) => command);
		expect(commands).not.toContain("download_hub_file_to");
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
		mocks.invoke.mockResolvedValue({ outcome: "cancelled" });
		mocks.listen.mockResolvedValue(() => {});
		showEntries([file("notes.md"), link("latest")]);
		mountBrowser({ writer: false });
		await settle();
		rowEl("notes.md").click();
		await nextTick();
		expect(downloadButton().textContent?.trim()).toBe("Download…");
		downloadButton().click();
		await vi.waitFor(() => expect(mocks.invoke).toHaveBeenCalledTimes(1));
		await settle();
		expect(card()).toBeNull();
		expect(mocks.invoke.mock.calls.map(([command]) => command)).toEqual(["pick_download_target"]);
		key(rowEl("notes.md"), "a", { ctrlKey: true });
		await nextTick();
		downloadButton().click();
		await settle();
		expect(card()).not.toBeNull();
		expect(mocks.invoke).toHaveBeenCalledTimes(1);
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

	it("downloads a selection: in a browser, a folder says where it works", async () => {
		showEntries([folder("www"), file("notes.md")]);
		mountBrowser();
		await settle();
		rowEl("www").click();
		await nextTick();
		expect(downloadButton().disabled).toBe(true);
		expect(reason()).toBe("Downloading folders works in the Lasterm app for now");
		rowEl("notes.md").click();
		await nextTick();
		expect(downloadButton().disabled).toBe(false);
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

	it("selects several entries, kept by name through a refresh and ended by a folder change", async () => {
		click("b.txt");
		click("d.txt", { ctrlKey: true });
		// A new first row moves every index; one of the two is gone.
		entries = ["0.txt", "a.txt", "c.txt", "d.txt", "e.txt"].map(file);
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
			[...root.querySelectorAll<HTMLButtonElement>(".files-actions .files-btn")]
				.find((button) => (button.textContent ?? "").includes("Download"))
				?.click();
			await settle();
			const text = root.querySelector(".download-card")?.textContent ?? "none";
			key(root.querySelector(".download-card") as HTMLElement, "Escape");
			await settle();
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
		const menu = root.querySelector('[role="menu"]') as HTMLElement;
		expect(menu.getAttribute("aria-label")).toBe("Columns");
		const items = [...menu.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')];
		expect(items.map((el) => [el.textContent?.trim(), el.getAttribute("aria-checked")])).toEqual([
			["✓ Size", "true"],
			["✓ Modified", "true"],
			["✓ Mode", "true"],
			["✓ Owner", "true"],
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
			[...root.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')].map((el) =>
				el.getAttribute("aria-checked"),
			),
		).toEqual(["true", "false", "true", "true"]);
		(root.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')[1] as HTMLElement).click();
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
		const item = [...root.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')][1];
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
		expect(root.querySelector('[role="menu"]')?.hasAttribute("data-own-escape")).toBe(true);
	});

	it("puts the keyboard on the Name header when the choice hid the header it came from", async () => {
		mountBrowser();
		await settle();
		const origin = sortButton("Modified");
		origin.focus();
		origin.dispatchEvent(menuRequest());
		await settle();
		const menu = root.querySelector('[role="menu"]') as HTMLElement;
		const modified = [...menu.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')][1];
		modified?.click();
		await settle();
		key(modified as HTMLElement, "Tab");
		await settle();
		expect(document.activeElement).toBe(sortButton("Name"));
	});

	it("closes the menu on Escape and puts the keyboard back on the header", async () => {
		mountBrowser();
		await settle();
		const button = sortButton("Size");
		button.focus();
		button.dispatchEvent(menuRequest());
		await settle();
		const menu = root.querySelector('[role="menu"]') as HTMLElement;
		key(menu.querySelector('[role="menuitemcheckbox"]') as HTMLElement, "Escape");
		await settle();
		expect(root.querySelector('[role="menu"]')).toBeNull();
		expect(document.activeElement).toBe(button);
	});

	it("moves in the menu with the arrows, closes it on Tab, and on a press elsewhere", async () => {
		mountBrowser();
		await settle();
		const open = async (): Promise<HTMLElement[]> => {
			sortButton("Size").focus();
			sortButton("Size").dispatchEvent(menuRequest());
			await settle();
			return [...root.querySelectorAll<HTMLElement>('[role^="menuitem"]')];
		};
		let items = await open();
		expect(document.activeElement).toBe(items[0]);
		const menu = root.querySelector('[role="menu"]') as HTMLElement;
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
		expect(root.querySelector('[role="menu"]')).toBeNull();
		expect(document.activeElement).toBe(sortButton("Size"));
		items = await open();
		expect(items).toHaveLength(5);
		document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
		await settle();
		expect(root.querySelector('[role="menu"]')).toBeNull();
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
		const reset = [...root.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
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
		expect(root.querySelector('[role="menu"]')).toBeNull();
	});
});
