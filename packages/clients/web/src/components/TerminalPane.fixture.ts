/**
 * TerminalPane mounted whole over its real terminal composable, for its specs
 * (#927, #936). Only xterm and its addons, which need a real canvas, are stood
 * in, as in composables/useTerminal.spec.ts: the stand-in records every clear
 * and write, and takes keys, typing and resizes as xterm does. The hub is a
 * socket the test answers, and the pane's parent records what it emits.
 *
 * Import it first: it registers its module mocks before anything imports the
 * pane, and sets a fresh window up around each test.
 */
import type { EndedOutput, Host, TerminalProfile } from "@lasterm/shared";
import { createPinia, type Pinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, vi } from "vitest";
import {
	type App,
	type Component,
	type ComputedRef,
	computed,
	createApp,
	defineComponent,
	h,
	nextTick,
	provide,
	type Ref,
	toRaw,
} from "vue";

/** One terminal the pane made, as the stand-in for xterm keeps it. */
export interface StandInTerminal {
	/** Data typed into it, as if by the user. */
	input(data: string): void;
	cols: number;
	rows: number;
	options: Record<string, unknown>;
	element: HTMLElement;
	/** Its helper textarea, where the keyboard and a paste arrive. */
	textarea: HTMLTextAreaElement;
	/** Where its view is in its buffer: `scrollToBottom` brings `viewportY` to `baseY`. */
	buffer: { active: { viewportY: number; baseY: number; length: number } };
	/** The key handler xterm was last given: xterm keeps one. */
	keyHandler: ((ev: KeyboardEvent) => boolean) | null;
	dataListeners: Array<(data: string) => void>;
	/** As xterm's `onBinary`: where it puts mouse reports in its default encoding. */
	binaryListeners: Array<(data: string) => void>;
	/** What it parsed since it was made or last reset: its screen. */
	parsed: string[];
	/** Disposed: out of the page, telling nothing to anyone. */
	disposed: boolean;
	unicode: { activeVersion: string };
	/** Takes the keyboard, in its helper textarea. */
	focus(): void;
	/** As xterm: a change of size is told to its listeners. */
	resize(cols: number, rows: number): void;
}

/** The search addon a terminal was given, as the stand-in keeps it. */
export interface StandInSearch {
	findNext: ReturnType<typeof vi.fn>;
	dispose: ReturnType<typeof vi.fn>;
	/** The addon reports results, as `onDidChangeResults` does. */
	report(resultCount: number, resultIndex: number): void;
}

/** What the pane asked its profile for, and the profile it holds. */
export interface PaneProfile {
	hostId: Readonly<Ref<string | null | undefined>>;
	channelId: Readonly<Ref<string | null | undefined>>;
	profile: Ref<TerminalProfile>;
	/** The host and terminal the profile was last read for: null until it is read. */
	resolvedFor: Ref<{ hostId: string | null; channelId: string | null } | null>;
	/** Whether a read follows each change of host or terminal, as a request answered at once. */
	readsAtOnce: Ref<boolean>;
	/** The profile is read now, for the host and terminal the pane asks about. */
	read(): void;
}

const xterm = vi.hoisted(() => ({
	/** Clears and writes in order: "<reset>" for a clear, the text for a write. */
	events: [] as string[],
	/**
	 * When a write is parsed: "now", inside `write()`, as xterm does right
	 * after user input; "later", when the test drains, as xterm's timer does.
	 * A parse rings the bell for a BEL, then calls the write's callback.
	 */
	parse: "now" as "now" | "later",
	queue: [] as Array<(() => void) & { terminal?: unknown }>,
	/** The terminal settings the pane reads. */
	profile: {} as Record<string, unknown>,
	/** Whether a pane's profile is read as soon as it asks, and again whenever it asks anew. */
	profileRead: true,
	/** Whether the terminal has text selected. */
	selection: false,
	/** Each pane's profile, in the order the panes were set up. */
	profiles: [] as unknown[],
	/** The terminals made, in order. */
	terminals: [] as unknown[],
	/** The search addons made, in order. */
	searches: [] as unknown[],
	/** The size a fit gives a terminal: what its pane holds. */
	fit: { cols: 80, rows: 24 },
	/** Told of every write a terminal takes, as it takes it. */
	onWrite: null as ((terminal: StandInTerminal, text: string) => void) | null,
	/** Told of every reset of a terminal, which clears its screen. */
	onReset: null as ((terminal: StandInTerminal) => void) | null,
	/**
	 * What xterm answers by itself to a write it parses, such as a cursor-position
	 * query: handed on as typed input. None by default.
	 */
	answer: null as ((text: string) => string | null) | null,
}));

/** Parse every write taken so far, in order, whichever terminal took it. */
export function drain(): void {
	for (let next = xterm.queue.shift(); next !== undefined; next = xterm.queue.shift()) next();
}

/**
 * Parse the writes `terminal` took, in order, leaving every other terminal's
 * queued: each real xterm parses on a timer of its own. `count` parses only
 * that many.
 */
export function parseOf(terminal: StandInTerminal, count = Number.POSITIVE_INFINITY): void {
	for (let done = 0; done < count; done++) {
		const at = xterm.queue.findIndex((parse) => parse.terminal === terminal);
		if (at === -1) return;
		const [parse] = xterm.queue.splice(at, 1);
		parse?.();
	}
}

/** Drop what `terminal` has not parsed yet, as an xterm disposed on xterm's development branch does. */
export function dropQueueOf(terminal: StandInTerminal): void {
	xterm.queue = xterm.queue.filter((parse) => parse.terminal !== terminal);
}

/** The OSC 0 and 2 titles, ended by a BEL, in what is parsed: what xterm reports to `onTitleChange`. */
function titlesIn(text: string): string[] {
	const titles: string[] = [];
	for (const start of ["\u001b]0;", "\u001b]2;"]) {
		for (let at = text.indexOf(start); at !== -1; at = text.indexOf(start, at + 1)) {
			const end = text.indexOf("\u0007", at);
			if (end !== -1) titles.push(text.slice(at + start.length, end));
		}
	}
	return titles;
}

vi.mock("@xterm/xterm", () => ({
	Terminal: class {
		options: Record<string, unknown>;
		cols = 80;
		rows = 24;
		/** As xterm's: refuses a version no addon provides. */
		unicode = {
			versions: ["6"],
			active: "6",
			get activeVersion(): string {
				return this.active;
			},
			set activeVersion(version: string) {
				if (!this.versions.includes(version))
					throw new Error(`unknown Unicode version "${version}"`);
				this.active = version;
			},
		};
		element = document.createElement("div");
		buffer = { active: { viewportY: 0, baseY: 0, length: 0 } };
		_core = { _renderService: { dimensions: { css: { cell: { width: 9, height: 17 } } } } };
		keyHandler: ((ev: KeyboardEvent) => boolean) | null = null;
		dataListeners: Array<(data: string) => void> = [];
		binaryListeners: Array<(data: string) => void> = [];
		/** What it parsed since it was made or last reset: its screen. */
		parsed: string[] = [];
		disposed = false;
		private resizeListeners: Array<(size: { cols: number; rows: number }) => void> = [];
		private bellListeners: Array<() => void> = [];
		private titleListeners: Array<(title: string) => void> = [];
		private scrollListeners: Array<() => void> = [];
		/** Where xterm takes the keyboard: its helper textarea, inside its element. */
		textarea = document.createElement("textarea");
		/** As xterm's modes; a test sets bracketed paste here, as a program's `?2004h` would (#1015). */
		modes = { bracketedPasteMode: false };
		/** As xterm's parser: handlers for sequences, which this double never calls (#1012). */
		parser = { registerCsiHandler: () => ({ dispose() {} }) };
		constructor(options: Record<string, unknown>) {
			this.options = { ...options };
			// As xterm: it starts at the size it is given, 80×24 otherwise.
			if (typeof options.cols === "number") this.cols = options.cols;
			if (typeof options.rows === "number") this.rows = options.rows;
			this.element.className = "xterm";
			this.textarea.className = "xterm-helper-textarea";
			this.element.appendChild(this.textarea);
			// As xterm 6.0.0: it pastes on a paste event at its textarea or its
			// element, stopping it there (`Clipboard.ts`, `handlePasteEvent`).
			const paste = (event: ClipboardEvent): void => {
				event.stopPropagation();
				this.paste(event.clipboardData?.getData("text/plain") ?? "");
			};
			this.textarea.addEventListener("paste", paste);
			this.element.addEventListener("paste", paste);
			xterm.terminals.push(this);
		}
		loadAddon(addon: { activate?: (terminal: unknown) => void }): void {
			addon.activate?.(this);
		}
		open(parent: HTMLElement): void {
			parent.appendChild(this.element);
		}
		onData(listener: (data: string) => void) {
			this.dataListeners.push(listener);
			return {
				dispose: () => {
					this.dataListeners = this.dataListeners.filter((l) => l !== listener);
				},
			};
		}
		onBinary(listener: (data: string) => void) {
			this.binaryListeners.push(listener);
			return {
				dispose: () => {
					this.binaryListeners = this.binaryListeners.filter((l) => l !== listener);
				},
			};
		}
		onResize(listener: (size: { cols: number; rows: number }) => void) {
			this.resizeListeners.push(listener);
			return {
				dispose: () => {
					this.resizeListeners = this.resizeListeners.filter((l) => l !== listener);
				},
			};
		}
		onTitleChange(listener: (title: string) => void) {
			this.titleListeners.push(listener);
			return { dispose() {} };
		}
		onBell(listener: () => void) {
			this.bellListeners.push(listener);
			return { dispose() {} };
		}
		/** As xterm: a parse that moves the screen by a line reports a scroll, at the bottom. */
		onScroll(listener: () => void) {
			this.scrollListeners.push(listener);
			return { dispose() {} };
		}
		/** As xterm: the handler given last is the one it asks. */
		attachCustomKeyEventHandler(handler: (ev: KeyboardEvent) => boolean): void {
			this.keyHandler = handler;
		}
		hasSelection(): boolean {
			return xterm.selection;
		}
		getSelection(): string {
			return xterm.selection ? "selected terminal text" : "";
		}
		focus(): void {
			this.textarea.focus();
		}
		/** As xterm: the view goes down to the bottom of the buffer. */
		scrollToBottom(): void {
			this.buffer.active.viewportY = this.buffer.active.baseY;
		}
		/** As xterm: the selection goes. */
		clearSelection(): void {
			xterm.selection = false;
		}
		/** As xterm 6.0.0's `paste`: line ends made CRs, bracketed while bracketed paste is on. */
		paste(text: string): void {
			const lines = text.replace(/\r?\n/g, "\r");
			this.input(this.modes.bracketedPasteMode ? `\u001b[200~${lines}\u001b[201~` : lines);
		}
		/** As xterm's `input`: data sent as if the user typed it, to the onData listeners. */
		input(data: string, _wasUserInput = true): void {
			for (const listener of [...this.dataListeners]) listener(data);
		}
		/** As xterm: a change of size is told to its listeners. */
		resize(cols: number, rows: number): void {
			if (cols === this.cols && rows === this.rows) return;
			this.cols = cols;
			this.rows = rows;
			for (const listener of [...this.resizeListeners]) listener({ cols, rows });
		}
		reset(): void {
			xterm.events.push("<reset>");
			this.parsed = [];
			xterm.onReset?.(toRaw(this) as unknown as StandInTerminal);
		}
		write(data: string | Uint8Array, callback?: () => void): void {
			const text = typeof data === "string" ? data : new TextDecoder().decode(data);
			if (text !== "") xterm.events.push(text);
			// The pane holds its terminal in a ref: `this` may be its reactive proxy.
			const self = toRaw(this);
			xterm.onWrite?.(self as unknown as StandInTerminal, text);
			const parse = Object.assign(
				() => {
					if (text !== "") self.parsed.push(text);
					for (const title of titlesIn(text)) {
						for (const listener of [...self.titleListeners]) listener(title);
					}
					if (text.includes("\u0007")) for (const listener of [...self.bellListeners]) listener();
					if (text.includes("\n")) for (const listener of [...self.scrollListeners]) listener();
					const answer = xterm.answer?.(text) ?? null;
					if (answer !== null) for (const listener of [...self.dataListeners]) listener(answer);
					callback?.();
				},
				{ terminal: self },
			);
			if (xterm.parse === "now") parse();
			else xterm.queue.push(parse);
		}
		/**
		 * As xterm 6.0.0: its element leaves the page and its listeners go, but
		 * what it took still parses, callbacks included.
		 */
		dispose(): void {
			this.disposed = true;
			this.dataListeners = [];
			this.binaryListeners = [];
			this.bellListeners = [];
			this.titleListeners = [];
			this.scrollListeners = [];
			this.resizeListeners = [];
			this.element.remove();
		}
	},
}));

// A fit sizes the terminal to its pane, which holds `xterm.fit`.
vi.mock("@xterm/addon-fit", () => ({
	FitAddon: class {
		private terminal: { resize(cols: number, rows: number): void } | null = null;
		activate(terminal: { resize(cols: number, rows: number): void }): void {
			this.terminal = terminal;
		}
		fit(): void {
			this.terminal?.resize(xterm.fit.cols, xterm.fit.rows);
		}
	},
}));

// As xterm's: it provides version 11 to the terminal it is loaded into.
vi.mock("@xterm/addon-unicode11", () => ({
	Unicode11Addon: class {
		activate(terminal: { unicode: { versions: string[] } }): void {
			terminal.unicode.versions.push("11");
		}
	},
}));

vi.mock("@xterm/addon-search", () => ({
	SearchAddon: class {
		findNext = vi.fn(() => true);
		findPrevious = vi.fn(() => true);
		clearDecorations = vi.fn();
		clearActiveDecoration = vi.fn();
		dispose = vi.fn();
		private resultListeners: Array<(e: { resultCount: number; resultIndex: number }) => void> = [];
		onDidChangeResults = vi.fn(
			(listener: (e: { resultCount: number; resultIndex: number }) => void) => {
				this.resultListeners.push(listener);
				return { dispose() {} };
			},
		);
		constructor() {
			xterm.searches.push(this);
		}
		report(resultCount: number, resultIndex: number): void {
			for (const listener of [...this.resultListeners]) listener({ resultCount, resultIndex });
		}
	},
}));

vi.mock("../composables/terminal-font.js", () => ({
	awaitTerminalFont: () => Promise.resolve(),
}));

// The terminal's settings, read for it at once unless a test says otherwise:
// "When a terminal ends" asks, its default, so an end the pane finds shows the
// card (#592, #595). The test sees which host and terminal the pane asked
// for, and can change the profile, or hold its reading back and read it when
// it says, as a reload would: `resolvedFor` stays the context of the last read,
// which may be an older host or terminal than the pane asks about now.
vi.mock("../composables/useResolvedProfile.js", async () => {
	const { DEFAULT_PROFILE } = await import("@lasterm/shared");
	const { ref, watch } = await import("vue");
	return {
		useResolvedProfile: (
			hostId: { value: string | null | undefined },
			channelId: { value: string | null | undefined },
		) => {
			const profile = ref({ ...DEFAULT_PROFILE, ...xterm.profile });
			const asked = () => ({ hostId: hostId.value ?? null, channelId: channelId.value ?? null });
			const readsAtOnce = ref(xterm.profileRead);
			const resolvedFor = ref<{ hostId: string | null; channelId: string | null } | null>(
				readsAtOnce.value ? asked() : null,
			);
			const read = () => {
				resolvedFor.value = asked();
			};
			watch([hostId, channelId], () => {
				if (readsAtOnce.value) read();
			});
			xterm.profiles.push({ hostId, channelId, profile, resolvedFor, readsAtOnce, read });
			return { profile, resolvedFor, channelTheme: ref(undefined), reload: async () => read() };
		},
	};
});

vi.mock("../composables/useBellSound.js", () => ({ playBellSound: vi.fn() }));

import { CHANNELS_ON_SCREEN_KEY } from "../composables/displayedChannels.js";
import { playBellSound } from "../composables/useBellSound.js";
import { useAuthStore } from "../stores/auth.js";
import { useChannelsStore } from "../stores/channels.js";
import { useSessionStore } from "../stores/session.js";
import TerminalPane from "./TerminalPane.vue";

export { xterm };

/** The bell sound the pane plays, as a mock. */
export const bellSound = vi.mocked(playBellSound);

export const HOST = "01HZZZZZZZZZZZZZZZZZZZZZH0";
export const T = "01HZZZZZZZZZZZZZZZZZZZZZT1";
export const S = "01HZZZZZZZZZZZZZZZZZZZZZS2";
/** This window, as the hub knows it: the holder of a write lock it takes. */
export const CLIENT = "01HZZZZZZZZZZZZZZZZZZZZCL1";
export const MOUSE_OFF = "\u001b[?1000l";

export type Frame = { type: string } & Record<string, unknown>;
type Listener = (msg: unknown) => void;

let app: App | null = null;
let pinia: Pinia;
export let root: HTMLElement;
/** Every frame the pane sent, in order. */
export let sent: Frame[];
/** A frame from the hub, handed to every listener for its type. */
export let hear: (msg: Frame) => void;
/** What the pane emitted to its parent, in order: the event, then its arguments. */
export let emitted: unknown[][];
/** How many listeners the window has for frames of `type` now. */
export let listening: (type: string) => number;
/** The window's socket drops: it says it is down to those listening (#1014). */
export let dropConnection: () => void;

/** A hub the test answers: every frame the pane sends is kept in `sent`. */
function fakeHub(): void {
	const listeners = new Map<string, Listener[]>();
	hear = (msg) => {
		for (const cb of [...(listeners.get(msg.type) ?? [])]) cb(msg);
	};
	listening = (type) => listeners.get(type)?.length ?? 0;
	const downListeners: Array<() => void> = [];
	dropConnection = () => {
		socket.isConnected = false;
		for (const cb of [...downListeners]) cb();
	};
	const socket = {
		isConnected: true,
		on: vi.fn((type: string, cb: Listener) => {
			listeners.set(type, [...(listeners.get(type) ?? []), cb]);
			return () =>
				listeners.set(
					type,
					(listeners.get(type) ?? []).filter((c) => c !== cb),
				);
		}),
		onReconnect: () => () => {},
		onDisconnect: (cb: () => void) => {
			downListeners.push(cb);
			return () => {
				const at = downListeners.indexOf(cb);
				if (at !== -1) downListeners.splice(at, 1);
			};
		},
		send: vi.fn((msg: Frame) => {
			sent.push(msg);
		}),
	};
	// Restart asks only a hub the window is paired with.
	const auth = useAuthStore();
	auth.token = "a".repeat(64);
	auth.clientId = CLIENT;
	const sessionStore = useSessionStore();
	sessionStore.hubEchoesSpawnRequestId = true;
	sessionStore.connected = true;
	sessionStore.wsClient = socket as unknown as typeof sessionStore.wsClient;
	vi.spyOn(sessionStore, "connect").mockResolvedValue();
}

export const attaches = () => sent.filter((m) => m.type === "ATTACH");
export const spawns = () => sent.filter((m) => m.type === "SPAWN");
export const paneText = (): string => root.textContent?.replace(/\s+/g, " ") ?? "";
export const button = (label: string) =>
	[...root.querySelectorAll("button")].find((b) => b.textContent?.trim() === label);
/** An entry of the terminal's menu, by its text without its shortcut. */
export const menuEntry = (label: string) =>
	[...document.querySelectorAll<HTMLButtonElement>(".context-menu .app-menu-item")].find(
		(b) => b.querySelector(".app-menu-item__text")?.textContent?.trim() === label,
	);

export const lastOutput = (over: Partial<EndedOutput> = {}): EndedOutput => ({
	snapshot: { serialized: "LAST-SCREEN", cols: 100, rows: 30, cursorX: 0, cursorY: 0 },
	tail: [new TextEncoder().encode("fail: no such file")],
	cols: 100,
	rows: 30,
	...over,
});

/** The hub refuses an ATTACH: the terminal has ended. */
export function refuse(channelId: string, last?: EndedOutput): void {
	hear({
		type: "ERROR",
		code: "CHANNEL_DEAD",
		message: "This terminal has ended.",
		channelId,
		...(last !== undefined && { lastOutput: last }),
	});
}

/**
 * The hub answers an ATTACH from the terminal itself, at the PTY's size of
 * 100×30; with `cached: true`, from what it remembers of it.
 */
export function attachOk(channelId: string, serialized: string, over: Partial<Frame> = {}): void {
	hear({
		type: "ATTACH_OK",
		channelId,
		snapshot: { serialized, cols: 100, rows: 30, cursorX: 0, cursorY: 0 },
		tail: [],
		writeLockHolder: null,
		cached: false,
		cols: 100,
		rows: 30,
		...over,
	});
}

/** The hub answers the pane's last SPAWN: the terminal runs, as `channelId`. */
export function spawnOk(channelId: string): void {
	const spawn = spawns().at(-1);
	if (spawn === undefined) throw new Error("the pane sent no SPAWN");
	hear({ type: "SPAWN_OK", channelId, requestId: spawn.requestId });
}

/** The hub refuses the pane's last SPAWN, as it does: an ERROR under the SPAWN's name. */
export function spawnRefused(code: string, message: string, over: Partial<Frame> = {}): void {
	const spawn = spawns().at(-1);
	if (spawn === undefined) throw new Error("the pane sent no SPAWN");
	hear({ type: "ERROR", code, message, requestId: spawn.requestId, ...over });
}

/** A new window: its stores, and a hub the test answers. Set the stores up, then mount. */
export function freshWindow(): void {
	pinia = createPinia();
	setActivePinia(pinia);
	fakeHub();
}

/** What the pane is mounted with: its props, and the panes its layout says are on screen. */
export interface PaneProps {
	/** The terminal it shows; the parent swaps it for the real one once a spawn is answered, as App does. */
	channel: Ref<string | null>;
	/** The host the rail had selected when the pane was made. */
	hostId?: string | null;
	/** The terminals of the tab shown, as the layout provides them; none: no layout. */
	onScreen?: Ref<ReadonlySet<string>>;
	/** A second pane beside it, over this terminal, as a split shows two. */
	beside?: Ref<string | null>;
	/** Which pane is the active one, told from the other: 0 the first, 1 the one beside it. */
	activeAt?: Ref<number>;
}

/** Mount the pane in the window `freshWindow` set up. */
export function mount({ channel, hostId = HOST, onScreen, beside, activeAt }: PaneProps): void {
	const Parent = defineComponent({
		setup() {
			if (onScreen !== undefined) {
				provide(
					CHANNELS_ON_SCREEN_KEY,
					computed(() => onScreen.value) as ComputedRef<ReadonlySet<string>>,
				);
			}
			const pane = (shows: Ref<string | null>, at = 0) =>
				h(TerminalPane, {
					...(activeAt !== undefined && { active: activeAt.value === at, marked: true }),
					channelId: shows.value,
					hostId,
					onClosePane: (...args: unknown[]) => emitted.push(["close-pane", ...args]),
					onConfigureCommand: (...args: unknown[]) => emitted.push(["configure-command", ...args]),
					onChannelSpawned: (tempId: string, realId: string) => {
						emitted.push(["channel-spawned", tempId, realId]);
						if (shows.value === tempId) shows.value = realId;
					},
				});
			return () => (beside === undefined ? pane(channel) : [pane(channel), pane(beside, 1)]);
		},
	});
	mountRoot(Parent);
}

/** Mount `component` as the window's page, in the window `freshWindow` set up: a layout of panes, say. */
export function mountRoot(component: Component): void {
	root = document.createElement("div");
	document.body.appendChild(root);
	app = createApp(component);
	app.use(pinia);
	app.mount(root);
}

/** Close the pane, as its parent does when its tab or split goes: it is unmounted. */
export function closePane(): void {
	app?.unmount();
	app = null;
}

/**
 * Mount a pane over `channel`, whose terminal the client's list says is
 * `status`: T and S run on HOST, and S has ended (code 1). `setUp` sets the
 * window's stores up further before the pane is mounted.
 */
export function mountPane(
	channel: Ref<string>,
	status: "dead" | "live",
	{ setUp, ...props }: Omit<PaneProps, "channel"> & { setUp?: () => void } = {},
): void {
	freshWindow();
	const channels = useChannelsStore();
	channels.registerChannelHost(T, HOST);
	channels.registerChannelHost(S, HOST);
	channels.updateChannelStatus(T, status, status === "dead" ? 1 : undefined);
	channels.updateChannelStatus(S, "dead", 1);
	setUp?.();
	mount({ channel: channel as Ref<string | null>, ...props });
}

/** A host as the hosts store lists it: an SSH host, with `profileJson` when given. */
export function host(id: string, label: string, profileJson?: string): Host {
	return {
		id,
		type: "ssh",
		label,
		iconType: "auto",
		trustRemoteHints: "ask",
		sortOrder: 0,
		os: null,
		arch: null,
		createdAt: "2026-11-11T00:00:00.000Z",
		updatedAt: "2026-11-11T00:00:00.000Z",
		...(profileJson !== undefined && { profileJson }),
	};
}

/** Let promises and watchers run. */
export async function settle(): Promise<void> {
	for (let i = 0; i < 5; i++) {
		await nextTick();
		await Promise.resolve();
	}
}

/** The pane's terminal, as the stand-in for xterm keeps it. */
export function terminal(): StandInTerminal {
	const last = xterm.terminals.at(-1) as StandInTerminal | undefined;
	if (last === undefined) throw new Error("the pane made no terminal");
	return last;
}

/** The profile the pane set up first asked for. */
export function paneProfile(): PaneProfile {
	const first = xterm.profiles[0] as PaneProfile | undefined;
	if (first === undefined) throw new Error("the pane asked for no profile");
	return first;
}

/**
 * A key event in the terminal, as xterm takes it: its key handler first, and,
 * for a keydown it lets through, `data` typed into the terminal. xterm hands
 * its handler keydown, keypress and keyup alike. Says whether the handler let
 * the event through.
 */
export function press(
	init: KeyboardEventInit,
	data: string,
	event: "keydown" | "keypress" | "keyup" = "keydown",
): boolean {
	const term = terminal();
	const through = term.keyHandler?.(new KeyboardEvent(event, init)) ?? true;
	if (through && event === "keydown")
		for (const listener of [...term.dataListeners]) listener(data);
	return through;
}

/** Text typed into the terminal, as xterm hands it on. */
export function type(data: string): void {
	for (const listener of [...terminal().dataListeners]) listener(data);
}

/** A mouse report in xterm's default encoding, as it hands it on: one character per byte. */
export function typeBinary(data: string): void {
	for (const listener of [...terminal().binaryListeners]) listener(data);
}

beforeEach(() => {
	// A test's timers are its own: a request it leaves unanswered times out
	// within it, or never, rather than ten seconds later in another test, where
	// its unmounted pane would still call its stores' actions, and each action
	// makes its own window's stores the active ones.
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	forgetWindow();
	bellSound.mockClear();
	vi.spyOn(console, "error").mockImplementation(() => {});
	vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 200 }));
});

/**
 * Forget what the last window sent, emitted and made, and the stand-in's
 * settings, as a new test starts: for a test that opens several windows in turn.
 */
export function forgetWindow(): void {
	sent = [];
	emitted = [];
	xterm.events.length = 0;
	xterm.parse = "now";
	xterm.queue.length = 0;
	xterm.profile = {};
	xterm.profileRead = true;
	xterm.selection = false;
	xterm.profiles.length = 0;
	xterm.terminals.length = 0;
	xterm.searches.length = 0;
	xterm.fit = { cols: 80, rows: 24 };
	xterm.onWrite = null;
	xterm.onReset = null;
	xterm.answer = null;
}

afterEach(() => {
	app?.unmount();
	app = null;
	root?.remove();
	vi.useRealTimers();
	vi.restoreAllMocks();
});
