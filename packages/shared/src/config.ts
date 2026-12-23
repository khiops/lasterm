// Config types and deep merge utility for lasterm config cascade
import type { AppearanceConfig } from "./appearance.js";
import type { ElevationMethod, Host, TerminalProfile } from "./entities.js";
import {
	DEFAULT_FILES_COLUMN_WIDTHS,
	DEFAULT_FILES_COLUMNS,
	DEFAULT_TRANSFER_PANEL_WIDTH,
	EXPERIMENTAL_CONFIG_KEYS,
	type ExperimentalConfig,
	TRANSFER_CONFIG_KEYS,
	TRANSFER_PROFILE_KEYS,
	TRANSFER_PROFILE_VALIDATORS,
	type TransferConfig,
} from "./file-transfer.js";
import type { HostRailBadgeSize } from "./host-rail.js";
import { isPlainObject } from "./utils.js";

export type { TerminalProfile };

export interface PaneLayout {
	direction: "horizontal" | "vertical";
	ratio: number;
	first: PaneLayout | { channelId: string };
	second: PaneLayout | { channelId: string };
}

export interface TabEntry {
	channelId: string;
	label?: string;
	panes?: PaneLayout;
}

export interface TabLayout {
	type: "tabs";
	tabs: TabEntry[];
}

/**
 * Deep merge utility for the config cascade (4 layers, last wins).
 *
 * Rules:
 * - Objects merge recursively
 * - Scalars overwrite
 * - null removes the key
 * - Arrays replace (not merged)
 * - undefined sources are skipped
 */
export function deepMerge<T extends object>(...sources: (Partial<T> | undefined | null)[]): T {
	const result: Record<string, unknown> = {};

	for (const source of sources) {
		if (source == null) continue;

		for (const key of Object.keys(source)) {
			const sourceVal = source[key as keyof typeof source];

			if (sourceVal === null) {
				// null removes the key
				delete result[key];
			} else if (
				sourceVal !== undefined &&
				isPlainObject(sourceVal) &&
				isPlainObject(result[key])
			) {
				// Both sides are plain objects — recurse
				result[key] = deepMerge(
					result[key] as Record<string, unknown>,
					sourceVal as Record<string, unknown>,
				);
			} else if (sourceVal !== undefined) {
				// Scalar, array, or new object key — overwrite
				result[key] = sourceVal;
			}
		}
	}

	return result as T;
}

// ─── UI behavioral config interfaces ─────────────────────────────────────────

export interface TabsConfig {
	/** Whether to show close button on tabs. Default: true */
	closeButton?: boolean;
	/** Where new tabs open: "end" | "afterActive". Default: "end" */
	newTabPosition?: "end" | "afterActive";
	/** Confirm before Close All. Default: true */
	confirmCloseAll?: boolean;
	/** Confirm before Close Others. Default: true */
	confirmCloseOthers?: boolean;
	/**
	 * Which tabs the bar shows. Default: "global"
	 *
	 * "global" keeps every tab in view whatever host is selected: one window,
	 * one row of terminals, wherever they run. "perHost" shows only the tabs
	 * whose terminals are on the host in view, so each host has its own bar and
	 * changing host changes the row. Neither closes anything: a tab out of view
	 * in "perHost" is still open, and comes back with its host.
	 */
	scope?: "global" | "perHost";
	/**
	 * How a tab says which host its terminal is on. Default: "dot"
	 *
	 * Tabs are global while terminals belong to hosts, so a tab bar with no
	 * marker is a list of names that may come from anywhere. The styles differ
	 * only in what they cost the eye: "dot" is a coloured bead, "initials"
	 * names the host outright and takes the most room, "edge" runs the host's colour
	 * along the top of the tab and adds nothing to its width, "none" says nothing.
	 */
	hostMarker?: "dot" | "initials" | "edge" | "none";
}

export interface PanesConfig {
	/** Max panes per tab. Default: 4 */
	maxPanes?: number;
	/**
	 * Closing a terminal that has ended leaves it listed in the sidebar, to
	 * restart later, instead of deleting it. Its output is not kept. Default: false
	 */
	keepEnded?: boolean;
}

export interface ChannelsConfig {
	/** Name for the ungrouped channels bucket. Unset: "General" in the display language */
	defaultGroupName?: string;
	/** Auto-assign new channels to a group. Default: "none" */
	autoGroup?: "none" | "first";
}

export interface StartupConfig {
	/** Auto-open welcome tab on host connect. Default: true */
	autoOpenWelcome?: boolean;
}

export interface TitleConfig {
	/** Title source: 'dynamic' uses OSC 0/2, 'static' uses a fixed user-configured title, 'process' polls the foreground process name. Default: 'dynamic'. */
	source?: "dynamic" | "static" | "process";
	/** Fixed title shown when source = "static". */
	staticTitle?: string;
	/** Maximum display length for tab titles. Default: 50. */
	maxLength?: number;
	/** Where to place the ellipsis when truncating. Default: 'end'. */
	truncation?: "end" | "middle" | "start";
	/** Per-host title prefix (global default; per-host overrides via host profile). */
	prefix?: string;
	/** Whether to update the browser window/tab title. Default: true. */
	windowTitle?: boolean;
	/** Format string for the browser window title. Default: 'lasterm - {prefix}{host} - {title}'. */
	windowFormat?: string;
}

/**
 * `[search]`. Whether matches are marked in the scrollbar is not set here: it
 * is the terminal profile's `scrollbarMarkers`, which a host or a terminal can
 * override (#614).
 */
export interface SearchConfig {
	position?: "top-right" | "bottom-right" | "bottom-bar";
	highlightOnClose?: "clear" | "fade" | "persist";
	historySize?: number;
}

/**
 * `[keyboard]`: the window's keys (#639). The chords themselves are the app's
 * table (web `utils/app-shortcuts.ts`); making them configurable (#632) would
 * put its overrides here.
 */
export interface KeyboardConfig {
	/**
	 * The strip naming the keys that work where the keyboard is: at the bottom
	 * of Settings, and under the rail and the list while the keyboard is in the
	 * rail, the list or the tab bar. Global only. Default: true
	 */
	keyHints?: boolean;
}

// ---------------------------------------------------------------------------
// Notification configuration
// ---------------------------------------------------------------------------

export type ScrollMode = "auto" | "alwaysBottom" | "alwaysResume";
export type BellSound = "system" | "custom" | "mute";

export interface NotificationConfig {
	desktopNotifications?: boolean;
	groupingWindowMs?: number;
	activity?: {
		enabled?: boolean;
		minLines?: number;
		debounceMs?: number;
	};
	bell?: {
		enabled?: boolean;
		sound?: BellSound;
		customSoundFile?: string;
		desktopNotification?: boolean;
	};
	osc9?: {
		enabled?: boolean;
		desktopNotification?: boolean;
	};
	scroll?: {
		mode?: ScrollMode;
		autoThreshold?: number;
	};
}

export const DEFAULT_NOTIFICATION_CONFIG: Required<
	Pick<NotificationConfig, "desktopNotifications" | "groupingWindowMs">
> & {
	activity: Required<NonNullable<NotificationConfig["activity"]>>;
	bell: Required<NonNullable<NotificationConfig["bell"]>>;
	osc9: Required<NonNullable<NotificationConfig["osc9"]>>;
	scroll: Required<NonNullable<NotificationConfig["scroll"]>>;
} = {
	desktopNotifications: true,
	groupingWindowMs: 5000,
	activity: {
		enabled: true,
		minLines: 1,
		debounceMs: 500,
	},
	bell: {
		enabled: true,
		sound: "system",
		customSoundFile: "",
		desktopNotification: true,
	},
	osc9: {
		enabled: true,
		desktopNotification: true,
	},
	scroll: {
		mode: "auto",
		autoThreshold: 100,
	},
};

// ---------------------------------------------------------------------------
// Visual profile types (UX-07)
// ---------------------------------------------------------------------------

export type VisualPreset = "none" | "caution" | "danger" | "custom";
export type BorderStyle = "none" | "subtle" | "strong";

export interface VisualProfile {
	preset: VisualPreset;
	banner: {
		enabled: boolean;
		text: string;
		bgColor: string;
		textColor: string;
	};
	border: {
		style: BorderStyle;
		color: string;
	};
	tint: {
		enabled: boolean;
		color: string;
		opacity: number;
	};
}

/** Layer 1 built-in defaults for the terminal profile cascade. */
export const DEFAULT_PROFILE: TerminalProfile = {
	fontFamily: '"Consolas", "Liberation Mono", "Courier New", monospace',
	fontSize: 14,
	theme: "catppuccin-mocha",
	cursorStyle: "block",
	scrollback: 5000,
	bellSound: "mute" as BellSound,
	bellBadge: true,
	recordTerminals: false,
	scrollbarMarkers: true,
	wallpaper: "",
	wallpaperBlur: 0,
	wallpaperDim: 0,
	backgroundMode: "image",
	windowEffect: "none",
	envMode: "inherit",
	env: {},
	whenEnded: "ask",
	pasteWarning: "auto",
	transferDrop: "upload",
	transferConfirmDrop: true,
	transferOnConflict: "ask",
	transferFollowCwd: true,
	transferFallbackDir: "",
	transferVerify: true,
};

// ─── UI behavioral config (combined) ─────────────────────────────────────────

/** Persisted layout dimensions for resizable panels. */
export interface LayoutConfig {
	/**
	 * Host rail columns, 1 to 5 (#623): the rail's width follows from them and
	 * from the badge size. A `host_rail_width` in pixels, which the rail kept
	 * before, is read as the columns it holds. Default: 1.
	 */
	hostRailColumns: number;
	/** Host rail badge size, global only. Default: "medium", the badge the rail always had. */
	hostRailBadgeSize: HostRailBadgeSize;
	/** Channel sidebar width in pixels. 0 means collapsed. Default: 200. */
	sidebarWidth: number;
	/** The files panel's width in pixels, 240 to 4096, shown no wider than half of the area the panes and the panel share, as its edge was last dragged (#835, #1208). Default: 300. */
	transferPanelWidth: number;
	/** The columns the files panel lists after Name, comma-separated: "size,modified,mode,owner" (#1209). Narrow panels still drop some. */
	filesColumns: string;
	/** The files panel's Size column, in pixels, 40 to 400, as its edge was last dragged (#1209). Default: 52. */
	filesSizeWidth: number;
	/** The Modified column's width. Default: 64. */
	filesModifiedWidth: number;
	/** The Mode column's width. Default: 70. */
	filesModeWidth: number;
	/** The Owner column's width. Default: 80. */
	filesOwnerWidth: number;
}

export const DEFAULT_LAYOUT_CONFIG: LayoutConfig = {
	hostRailColumns: 1,
	hostRailBadgeSize: "medium",
	sidebarWidth: 200,
	transferPanelWidth: DEFAULT_TRANSFER_PANEL_WIDTH,
	filesColumns: DEFAULT_FILES_COLUMNS,
	filesSizeWidth: DEFAULT_FILES_COLUMN_WIDTHS.size,
	filesModifiedWidth: DEFAULT_FILES_COLUMN_WIDTHS.modified,
	filesModeWidth: DEFAULT_FILES_COLUMN_WIDTHS.mode,
	filesOwnerWidth: DEFAULT_FILES_COLUMN_WIDTHS.owner,
};

/** UI behavioral configuration (from [ui], [tabs], [panes], [channels], [startup], [title], [search], [layout], [keyboard], [transfer] and [experimental] in config.toml). */
export interface UiConfig {
	/** What to do when a channel dies: "close" the tab or keep it "readonly". Default: "readonly". */
	onChannelDead: "close" | "readonly";
	/** Tab behavior configuration. */
	tabs: TabsConfig;
	/** Pane behavior configuration. */
	panes: PanesConfig;
	/** Channel defaults configuration. */
	channels: ChannelsConfig;
	/** Startup behavior configuration. */
	startup: StartupConfig;
	/** Terminal title configuration. */
	title: TitleConfig;
	/** Search behavior configuration. */
	search: SearchConfig;
	/** Persisted panel layout dimensions. */
	layout: LayoutConfig;
	/** The window's keys: the key hints (#639). */
	keyboard: KeyboardConfig;
	/** The files panel (#835). */
	transfer: TransferConfig;
	/** The switches of features not finished yet (#835). */
	experimental: ExperimentalConfig;
}

// ─── Agent environment endpoint response ─────────────────────────────────────

/**
 * `GET /api/hosts/:id/agent-environment?mode=` (#576): the variables a terminal
 * on that host would start with in `mode`, before the profile changes
 * anything, as the agent there reports them. Fetched live, never stored.
 */
export interface AgentEnvironmentResponse {
	mode: "minimal" | "inherit";
	/** The OS the agent runs on; on "windows", names compare without case. */
	os: string;
	env: Record<string, string>;
}

// ─── Host connection endpoints' responses ─────────────────────────────────────

/**
 * `POST /api/hosts/:id/connect`, `/reconnect` and `/disconnect` (#648): what
 * the hub did. `connecting` is under way, and the host's SESSION_STATE says
 * how it ends; a failure is an ERROR to the window that asked, as for a
 * terminal's first connection.
 */
export interface HostConnectionResponse {
	status: "connected" | "connecting" | "disconnected";
	/** How many terminals of this hub ended with the connection it closed. */
	ended?: number;
}

/** Response of POST /api/hosts/:id/agent/stop-keeping, defined by SessionManager.stopKeepingAgent. */
export interface StopKeepingAgentResponse {
	outcome: "stopped" | "disabled_not_stopped";
	ended?: number;
	message?: string;
	host: Host;
}

// ─── Cascade endpoint response ────────────────────────────────────────────────

export interface CascadeResponse {
	terminal: {
		defaults: TerminalProfile;
		global: Partial<TerminalProfile>;
		host?: Partial<TerminalProfile>;
		channel?: Partial<TerminalProfile>;
		resolved: TerminalProfile;
	};
	ui: {
		defaults: UiConfig;
		global: Partial<UiConfig>;
		resolved: UiConfig;
	};
	appearance: AppearanceConfig;
	elevation: ElevationConfig;
	ssh: SshConfig;
}

// ─── Key whitelists for config write-back validation ──────────────────────────

export const TERMINAL_PROFILE_KEYS = [
	"fontFamily",
	"fontSize",
	"theme",
	"themeOverrides",
	"cursorStyle",
	"scrollback",
	"bellSound",
	"bellCustomFile",
	"bellBadge",
	"recordTerminals",
	"scrollbarMarkers",
	"wallpaper",
	"wallpaperBlur",
	"wallpaperDim",
	"backgroundMode",
	"windowEffect",
	"envMode",
	"env",
	"whenEnded",
	"pasteWarning",
	...TRANSFER_PROFILE_KEYS,
] as const;

export type TerminalProfileKey = (typeof TERMINAL_PROFILE_KEYS)[number];

/** When a paste of two or more lines asks first (#1015). */
export const PASTE_WARNINGS = ["auto", "always", "never"] as const;

export type PasteWarning = (typeof PASTE_WARNINGS)[number];

export function isPasteWarning(value: unknown): value is PasteWarning {
	return (PASTE_WARNINGS as readonly unknown[]).includes(value);
}

/**
 * The terminal-profile values that are checked, by key: what the hub's routes
 * refuse and what it does not read from `config.toml`. A key without an entry
 * is taken as given.
 */
export const TERMINAL_PROFILE_VALIDATORS: Readonly<Record<string, (value: unknown) => boolean>> = {
	...TRANSFER_PROFILE_VALIDATORS,
	pasteWarning: isPasteWarning,
	// Recording is consent: only a real boolean turns it on (#80).
	recordTerminals: (value) => typeof value === "boolean",
};

export const MAX_WALLPAPER_BLUR = 20;
export const MAX_WALLPAPER_SIZE = 10 * 1024 * 1024; // 10 MB
export const WALLPAPER_EXTENSIONS = ["jpg", "jpeg", "png", "webp", "gif", "avif"];

export const UI_CONFIG_SECTIONS = [
	"tabs",
	"panes",
	"channels",
	"startup",
	"title",
	"search",
	"layout",
	"keyboard",
	"transfer",
	"experimental",
] as const;

/** Per-section key whitelists — derived from the TypeScript interfaces above. */
export const TABS_CONFIG_KEYS = [
	"closeButton",
	"newTabPosition",
	"confirmCloseAll",
	"confirmCloseOthers",
	"hostMarker",
	"scope",
] as const;

export const PANES_CONFIG_KEYS = ["maxPanes", "keepEnded"] as const;

export const CHANNELS_CONFIG_KEYS = ["defaultGroupName", "autoGroup"] as const;

export const STARTUP_CONFIG_KEYS = ["autoOpenWelcome"] as const;

export const TITLE_CONFIG_KEYS = [
	"source",
	"staticTitle",
	"maxLength",
	"truncation",
	"prefix",
	"windowTitle",
	"windowFormat",
] as const;

export const SEARCH_CONFIG_KEYS = ["position", "highlightOnClose", "historySize"] as const;

export const LAYOUT_CONFIG_KEYS = [
	"hostRailColumns",
	"hostRailBadgeSize",
	"sidebarWidth",
	"transferPanelWidth",
	"filesColumns",
	"filesSizeWidth",
	"filesModifiedWidth",
	"filesModeWidth",
	"filesOwnerWidth",
] as const;

export const KEYBOARD_CONFIG_KEYS = ["keyHints"] as const;

/** Map from UI section name to its allowed keys. */
export const UI_SECTION_KEYS: Record<string, readonly string[]> = {
	tabs: TABS_CONFIG_KEYS,
	panes: PANES_CONFIG_KEYS,
	channels: CHANNELS_CONFIG_KEYS,
	startup: STARTUP_CONFIG_KEYS,
	title: TITLE_CONFIG_KEYS,
	search: SEARCH_CONFIG_KEYS,
	layout: LAYOUT_CONFIG_KEYS,
	keyboard: KEYBOARD_CONFIG_KEYS,
	transfer: TRANSFER_CONFIG_KEYS,
	experimental: EXPERIMENTAL_CONFIG_KEYS,
};

export interface ElevationConfig {
	methodLinux: ElevationMethod;
	methodDarwin: ElevationMethod;
	methodWindows: ElevationMethod;
	customCommandLinux?: string;
	customCommandDarwin?: string;
	customCommandWindows?: string;
}

export const DEFAULT_ELEVATION_CONFIG: ElevationConfig = {
	methodLinux: "sudo",
	methodDarwin: "sudo",
	methodWindows: "gsudo",
};

/** How this hub reaches hosts over SSH. */
export interface SshConfig {
	/**
	 * Whether a host key OpenSSH already trusts is trusted here without asking.
	 *
	 * Off until someone says otherwise: it hands this app a trust decision
	 * taken elsewhere, and that is theirs to extend, once, knowingly.
	 */
	trustKnownHosts: boolean;
	/**
	 * Whether a remote agent is left running as a daemon, so its terminals
	 * outlive the SSH connection that opened them (#79).
	 *
	 * Off until someone says otherwise: it leaves a process behind on the other
	 * machine, and that is a thing to agree to rather than to discover. Windows
	 * remotes ignore it — their daemon listens on a named pipe, which no SSH
	 * channel carries.
	 */
	remoteDaemon: boolean;
}

export const DEFAULT_SSH_CONFIG: SshConfig = {
	trustKnownHosts: false,
	remoteDaemon: false,
};

export const SSH_CONFIG_KEYS = ["trustKnownHosts", "remoteDaemon"] as const;

export const ELEVATION_CONFIG_KEYS = [
	"methodLinux",
	"methodDarwin",
	"methodWindows",
	"customCommandLinux",
	"customCommandDarwin",
	"customCommandWindows",
] as const;

// ─── Server configuration ────────────────────────────────────────────────────

/** TLS material supplied by an operator through [server] in config.toml. */
export type TlsConfig =
	| {
			certificatePath: string;
			keyPath: string;
	  }
	| {
			certificatePath?: never;
			keyPath?: never;
	  };

/** Server-level configuration (from [server] in config.toml). */
export interface ServerConfig {
	/**
	 * Allowed CORS origins (glob patterns, * matches port numbers).
	 * Defaults to localhost + 127.0.0.1 + Tauri origins.
	 */
	corsOrigins?: string[];
	/** A certificate/key pair. Omitting both selects the generated local identity. */
	tls?: TlsConfig;
}
