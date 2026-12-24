/**
 * The host rail as a grid of badges (#623): rows filled left to right, then
 * down; a ring in a grid where one column has its pill; centred group headers;
 * a drop that lands where the rail is read; the footer in the same rows.
 *
 * The rail is mounted with its real stores, fed hosts directly. Only the
 * calls that would reach the hub are stood in for.
 */
import { BUNDLED_THEMES, type Host, type HostGroup, type HostRailBadgeSize } from "@lasterm/shared";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type App, createApp, h, nextTick, ref } from "vue";
import { useHostsStore } from "../stores/hosts.js";
import { useThemeStore } from "../stores/theme.js";
import { useToastStore } from "../stores/toast.js";
import { shortcutLabel } from "../utils/app-shortcuts.js";
import "../styles/base.css";
import HostRail from "./HostRail.vue";

const STAMP = "2026-09-28T00:00:00.000Z";

/** A dark and a light theme, by name. */
const DARK = "one-half-dark";
const LIGHT = "solarized-light";

/** The outline drawn around `el`: width, style and colour. */
function outlineOf(el: Element): string {
	const style = getComputedStyle(el);
	return `${style.outlineWidth} ${style.outlineStyle} ${style.outlineColor}`;
}

/** happy-dom keeps computed styles until the DOM changes, and a focus change is not one: a node
 * added and removed makes it draw again. */
function restyle(): void {
	const mark = document.createComment("");
	document.body.append(mark);
	mark.remove();
}

function host(id: string, fields: Partial<Host> = {}): Host {
	return {
		id,
		type: "ssh",
		label: id,
		iconType: "auto",
		trustRemoteHints: "ask",
		sortOrder: 0,
		os: null,
		arch: null,
		createdAt: STAMP,
		updatedAt: STAMP,
		...fields,
	};
}

function group(id: string, name: string, sortOrder: number): HostGroup {
	return { id, name, sortOrder, createdAt: STAMP, updatedAt: STAMP };
}

/** local; Prod: a b c d e; Ungrouped: u1 u2. */
const HOSTS: Host[] = [
	host("local", { type: "local" }),
	...["a", "b", "c", "d", "e"].map((id, i) => host(id, { hostGroupId: "prod", sortOrder: i })),
	host("u1", { sortOrder: 0 }),
	host("u2", { sortOrder: 1 }),
];

// ─── Mounting ────────────────────────────────────────────────────────────────

let app: App | null = null;
let root: HTMLElement;
const columns = ref(1);
const badgeSize = ref<HostRailBadgeSize>("medium");
const recordingCount = ref(0);
const recordingsFull = ref(false);

function mountRail(options: { columns?: number; badgeSize?: HostRailBadgeSize } = {}) {
	columns.value = options.columns ?? 1;
	badgeSize.value = options.badgeSize ?? "medium";
	const hostsStore = useHostsStore();
	hostsStore.hosts = HOSTS.map((h) => ({ ...h }));
	hostsStore.hostGroups = [group("prod", "Prod", 0)];
	const fetchHosts = vi.spyOn(hostsStore, "fetchHosts").mockResolvedValue();
	const reorderHosts = vi.spyOn(hostsStore, "reorderHosts").mockResolvedValue({ ok: true });
	const moveHostToGroup = vi.spyOn(hostsStore, "moveHostToGroup").mockResolvedValue({ ok: true });

	root = document.createElement("div");
	document.body.appendChild(root);
	app = createApp({
		render: () =>
			h(HostRail, {
				columns: columns.value,
				badgeSize: badgeSize.value,
				recordingCount: recordingCount.value,
				recordingsFull: recordingsFull.value,
			}),
	});
	app.use(pinia);
	app.mount(root);
	return { hostsStore, fetchHosts, reorderHosts, moveHostToGroup };
}

let pinia: ReturnType<typeof createPinia>;

beforeEach(() => {
	recordingCount.value = 0;
	recordingsFull.value = false;
	localStorage.clear();
	pinia = createPinia();
	setActivePinia(pinia);
});

afterEach(() => {
	app?.unmount();
	app = null;
	root?.remove();
	vi.restoreAllMocks();
	document.documentElement.removeAttribute("style");
});

// ─── Reading the rail ────────────────────────────────────────────────────────

const rail = (): HTMLElement => root.querySelector(".host-rail") as HTMLElement;

/** The hosts of each row of badges, top to bottom. */
function hostRows(): string[][] {
	return [...root.querySelectorAll(".rail-hosts > .rail-row")].map((row) =>
		[...row.querySelectorAll(".badge-wrapper")].map((el) => el.getAttribute("data-host-id") ?? ""),
	);
}

function badge(id: string): HTMLElement {
	const el = root.querySelector(`.badge-wrapper[data-host-id="${id}"]`);
	if (!el) throw new Error(`no badge for ${id}`);
	return el as HTMLElement;
}

function header(name: string): HTMLElement {
	const el = [...root.querySelectorAll(".group-header")].find((h) =>
		h.querySelector(".group-label")?.textContent?.includes(name),
	);
	if (!el) throw new Error(`no header for ${name}`);
	return el as HTMLElement;
}

// ─── Dragging ────────────────────────────────────────────────────────────────

/** What a drag carries, as far as the rail reads it. */
function transfer() {
	const data = new Map<string, string>();
	return {
		effectAllowed: "",
		dropEffect: "",
		get types() {
			return [...data.keys()];
		},
		setData(type: string, value: string) {
			data.set(type, value);
		},
		getData(type: string) {
			return data.get(type) ?? "";
		},
	};
}

function fire(el: Element, type: string, dataTransfer: ReturnType<typeof transfer>): void {
	const event = new Event(type, { bubbles: true, cancelable: true });
	Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
	el.dispatchEvent(event);
}

/** Drag one badge over another, and hold it there. */
async function dragOver(from: string, to: Element): Promise<ReturnType<typeof transfer>> {
	const data = transfer();
	fire(badge(from), "dragstart", data);
	fire(to, "dragenter", data);
	fire(to, "dragover", data);
	await nextTick();
	return data;
}

// ─── Specs ───────────────────────────────────────────────────────────────────

describe("HostRail rows", () => {
	it("in one column, stacks every badge on its own row", () => {
		mountRail({ columns: 1 });
		expect(hostRows()).toEqual([["local"], ["a"], ["b"], ["c"], ["d"], ["e"], ["u1"], ["u2"]]);
		expect(rail().classList.contains("host-rail--grid")).toBe(false);
	});

	it("in three columns, fills each section's rows left to right, the local host alone first", () => {
		mountRail({ columns: 3 });
		expect(hostRows()).toEqual([["local"], ["a", "b", "c"], ["d", "e"], ["u1", "u2"]]);
		expect(rail().classList.contains("host-rail--grid")).toBe(true);
	});

	it("reads the same hosts in the same order, whatever the columns", async () => {
		mountRail({ columns: 1 });
		const oneColumn = hostRows().flat();
		columns.value = 3;
		await nextTick();
		expect(hostRows().flat()).toEqual(oneColumn);
	});

	it("puts the separator after the local host's row", () => {
		mountRail({ columns: 3 });
		const first = root.querySelector(".rail-hosts")?.children;
		expect(first?.[0]?.classList.contains("rail-row")).toBe(true);
		expect(first?.[1]?.classList.contains("rail-separator")).toBe(true);
	});

	it("sizes its badges from the badge size", async () => {
		mountRail({ columns: 3, badgeSize: "small" });
		expect(rail().style.getPropertyValue("--rail-badge")).toBe("28px");
		expect(rail().style.getPropertyValue("--rail-initials")).toBe("11px");
		badgeSize.value = "large";
		await nextTick();
		expect(rail().style.getPropertyValue("--rail-badge")).toBe("44px");
		expect(rail().style.getPropertyValue("--rail-squircle")).toBe("14px");
	});
});

describe("HostRail selection", () => {
	it("points the pill at the selected badge in one column", async () => {
		const { hostsStore } = mountRail({ columns: 1 });
		hostsStore.selectHost("b");
		await nextTick();
		expect(badge("b").querySelector(".selection-pill")).not.toBeNull();
		expect(root.querySelectorAll(".selection-pill")).toHaveLength(1);
		expect(root.querySelector(".badge--ring")).toBeNull();
	});

	it("rings the selected badge in a grid, with no pill", async () => {
		const { hostsStore } = mountRail({ columns: 3 });
		hostsStore.selectHost("b");
		await nextTick();
		expect(badge("b").querySelector(".badge")?.classList.contains("badge--ring")).toBe(true);
		expect(root.querySelectorAll(".badge--ring")).toHaveLength(1);
		expect(root.querySelector(".selection-pill")).toBeNull();
	});

	// A gap in the ground's colour, then its text's: each theme's own.
	it.each([
		[DARK, "0 0 0 2px #21252b, 0 0 0 4px #dcdfe4"],
		[LIGHT, "0 0 0 2px #eee8d5, 0 0 0 4px #4c5c62"],
	])("draws the ring from the ground's colour and its text's: %s", async (theme, ring) => {
		useThemeStore().applyTheme(BUNDLED_THEMES[theme]!);
		const { hostsStore } = mountRail({ columns: 3 });
		hostsStore.selectHost("b");
		await nextTick();
		// happy-dom keeps the line breaks between the shadows.
		const shadow = (id: string): string =>
			getComputedStyle(badge(id).querySelector(".badge") as Element).boxShadow.replace(/\s+/g, " ");
		expect(shadow("b")).toBe(ring);
		expect(shadow("c")).toBe("");
	});
});

describe("HostRail local badge (#656)", () => {
	it("draws a tint of the colour, and the emoji, saved for the local host", async () => {
		const { hostsStore } = mountRail();
		const disc = (): HTMLElement => badge("local").querySelector(".badge") as HTMLElement;
		const tint = () => disc().style.getPropertyValue("--badge-rest");
		const before = tint();
		// The host as the hub answers its update, which the store puts in the list.
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(
				JSON.stringify({
					id: "local",
					type: "local",
					label: "local",
					icon_type: "emoji",
					icon_value: "🚀",
					color: "#ff8800",
					trust_remote_hints: "ask",
					sort_order: 0,
					os: null,
					arch: null,
					created_at: STAMP,
					updated_at: STAMP,
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			),
		);
		await hostsStore.updateHost("local", {
			color: "#ff8800",
			icon_type: "emoji",
			icon_value: "🚀",
		});
		await nextTick();
		expect(before).not.toBe("#462e1e");
		// One part of #ff8800 in the ground of the default theme.
		expect(tint()).toBe("#462e1e");
		expect(disc().querySelector(".badge-initials")?.textContent).toBe("🚀");
	});
});

describe("HostRail group headers", () => {
	it("are centred", () => {
		mountRail({ columns: 1 });
		for (const name of ["Prod", "Ungrouped"]) {
			expect(getComputedStyle(header(name)).justifyContent, name).toBe("center");
		}
	});

	it("in a grid, have a hairline on each side and the host count", () => {
		mountRail({ columns: 3 });
		const prod = header("Prod");
		expect(prod.querySelectorAll(".group-hairline")).toHaveLength(2);
		expect(prod.firstElementChild?.classList.contains("group-hairline")).toBe(true);
		expect(prod.lastElementChild?.classList.contains("group-hairline")).toBe(true);
		expect(prod.querySelector(".group-count")?.textContent).toBe("5");

		const ungrouped = header("Ungrouped");
		expect(ungrouped.classList.contains("ungrouped-header")).toBe(true);
		expect(ungrouped.querySelectorAll(".group-hairline")).toHaveLength(2);
		expect(ungrouped.querySelector(".group-count")?.textContent).toBe("2");
	});

	it("in one column, have no hairline, and a count only when folded", async () => {
		mountRail({ columns: 1 });
		const prod = header("Prod");
		expect(prod.querySelector(".group-hairline")).toBeNull();
		expect(prod.querySelector(".group-count")).toBeNull();
		expect(header("Ungrouped").querySelector(".group-count")).toBeNull();

		prod.click();
		await nextTick();
		expect(header("Prod").querySelector(".group-count")?.textContent).toBe("5");
		expect(hostRows()).toEqual([["local"], ["u1"], ["u2"]]);
	});
});

describe("HostRail tooltip (#731)", () => {
	const groupLine = (id: string): string | undefined =>
		badge(id)
			.getAttribute("title")
			?.split("\n")
			.find((line) => line.startsWith("Group:"));

	it("names the group a host is in, by its groupId, and follows a rename", async () => {
		const { hostsStore } = mountRail();
		expect(groupLine("a")).toBe("Group: Prod");
		expect(groupLine("u1")).toBeUndefined();

		hostsStore.hostGroups = [group("prod", "Live", 0)];
		await nextTick();
		expect(groupLine("a")).toBe("Group: Live");
	});
	it("says an agent behind a refused socket forwarding is reached through a relay (#755)", async () => {
		const { hostsStore } = mountRail();
		hostsStore.rememberSocketForwardingRefused("a", true);
		await nextTick();
		const lines = badge("a").getAttribute("title")?.split("\n") ?? [];
		expect(lines).toContain("Socket forwarding refused: agent reached through a relay");
		expect(lines.join(" ")).not.toMatch(/end with the connection/);
	});

	// #755 AC-W2 / tooltip. Mutation: a tooltip that keeps the note once cleared.
	it("says a Windows host keeps no daemon while the hub says so, and not after", async () => {
		const { hostsStore } = mountRail();
		const said =
			"This host does not let Lasterm keep its agent running (this SSH session's job does not allow a process to break away; the daemon would end with the connection); its terminals run over the connection and end with it.";
		hostsStore.rememberRemoteDaemonUnavailable(
			"a",
			"this SSH session's job does not allow a process to break away; the daemon would end with the connection",
		);
		await nextTick();
		expect(badge("a").getAttribute("title")?.split("\n")).toContain(said);

		hostsStore.rememberRemoteDaemonUnavailable("a", undefined);
		await nextTick();
		expect(badge("a").getAttribute("title")?.split("\n")).not.toContain(said);
	});
});

describe("HostRail mark of an agent from before an update (#805)", () => {
	it("says the agent is replaced once none of this hub's terminals runs on it", async () => {
		const { hostsStore } = mountRail();
		hostsStore.rememberOutdatedAgent("local", { running: "0.15.0", expected: "0.15.1" });
		await nextTick();

		const dot = badge("local").querySelector(".status-dot--older-agent");
		expect(dot?.getAttribute("title")).toBe(
			"Served by agent 0.15.0; this hub carries 0.15.1. It is replaced as soon as none of this hub's terminals runs on it, unless other hubs hold terminals there.",
		);
		expect(badge("a").querySelector(".status-dot--older-agent")).toBeNull();
	});
});

describe("HostRail drag and drop", () => {
	it("in a grid, marks the drop with a vertical bar before the target", async () => {
		mountRail({ columns: 3 });
		await dragOver("e", badge("b"));
		expect(badge("b").querySelector(".drop-mark--vertical")).not.toBeNull();
		expect(root.querySelector(".drop-mark--horizontal")).toBeNull();
	});

	it("in one column, keeps the horizontal bar", async () => {
		mountRail({ columns: 1 });
		await dragOver("e", badge("b"));
		expect(badge("b").querySelector(".drop-mark--horizontal")).not.toBeNull();
		expect(root.querySelector(".drop-mark--vertical")).toBeNull();
	});

	it("reorders in reading order: e dropped on b lands between a and b", async () => {
		const { reorderHosts } = mountRail({ columns: 3 });
		const data = await dragOver("e", badge("b"));
		fire(badge("b"), "drop", data);
		expect(reorderHosts).toHaveBeenCalledExactlyOnceWith("prod", ["a", "e", "b", "c", "d"]);
		await nextTick();
		expect(root.querySelector(".drop-mark")).toBeNull();
	});

	it("reorders in reading order: a dropped on the first of the second row ends the first", async () => {
		const { reorderHosts } = mountRail({ columns: 3 });
		const data = await dragOver("a", badge("d"));
		fire(badge("d"), "drop", data);
		expect(reorderHosts).toHaveBeenCalledExactlyOnceWith("prod", ["b", "c", "a", "d", "e"]);
	});

	it("moves a badge from another section before the one it is dropped on", async () => {
		const { reorderHosts } = mountRail({ columns: 3 });
		const data = await dragOver("u1", badge("d"));
		fire(badge("d"), "drop", data);
		expect(reorderHosts).toHaveBeenCalledExactlyOnceWith("prod", ["a", "b", "c", "u1", "d", "e"]);
	});

	it("still moves a host into the group whose header it is dropped on", async () => {
		const { moveHostToGroup, reorderHosts } = mountRail({ columns: 3 });
		const data = await dragOver("u2", header("Prod"));
		fire(header("Prod"), "drop", data);
		expect(moveHostToGroup).toHaveBeenCalledExactlyOnceWith("u2", "prod");
		expect(reorderHosts).not.toHaveBeenCalled();
	});

	it("takes no drop on the local host, and does not let it move", async () => {
		const { reorderHosts } = mountRail({ columns: 3 });
		expect(badge("local").getAttribute("draggable")).toBe("false");
		expect(badge("a").getAttribute("draggable")).toBe("true");
		const data = await dragOver("a", badge("local"));
		expect(badge("local").querySelector(".drop-mark")).toBeNull();
		fire(badge("local"), "drop", data);
		expect(reorderHosts).not.toHaveBeenCalled();
	});
});

// A drop has no place of its own to say why the hub refused it: a toast does.
// That a refused order is taken back is the store's (stores/hosts.spec.ts).
describe("HostRail drops the hub refuses (#734)", () => {
	const toasts = (): string[] => useToastStore().messages.map((m) => m.text);
	const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
	const refused = (message: string) =>
		({ ok: false, status: 400, code: "VALIDATION_ERROR", message }) as const;

	it("says why a reorder was refused, and reloads nothing", async () => {
		const { reorderHosts, fetchHosts } = mountRail({ columns: 3 });
		fetchHosts.mockClear();
		reorderHosts.mockResolvedValueOnce(refused("host_ids must be a non-empty array"));

		fire(badge("b"), "drop", await dragOver("e", badge("b")));
		await settled();

		expect(toasts()).toEqual(["host_ids must be a non-empty array"]);
		expect(fetchHosts).not.toHaveBeenCalled();
	});

	it("says so when the hub does not answer a reorder", async () => {
		const { reorderHosts } = mountRail({ columns: 3 });
		reorderHosts.mockRejectedValueOnce(new TypeError("Failed to fetch"));

		fire(badge("b"), "drop", await dragOver("e", badge("b")));
		await settled();

		expect(toasts()).toEqual(["Could not reach the hub: Failed to fetch"]);
	});

	it("says why a host dropped on a group header was not moved, or that the hub did not answer", async () => {
		const { moveHostToGroup, fetchHosts } = mountRail({ columns: 3 });
		fetchHosts.mockClear();
		moveHostToGroup
			.mockResolvedValueOnce(refused("Host not found"))
			.mockRejectedValueOnce(new TypeError("Failed to fetch"));

		fire(header("Prod"), "drop", await dragOver("u2", header("Prod")));
		await settled();
		fire(header("Prod"), "drop", await dragOver("u1", header("Prod")));
		await settled();

		expect(toasts()).toEqual(["Host not found", "Could not reach the hub: Failed to fetch"]);
		expect(fetchHosts).not.toHaveBeenCalled();
	});

	it("says nothing of a drop that went through, and reloads the hosts", async () => {
		const { fetchHosts } = mountRail({ columns: 3 });
		fetchHosts.mockClear();

		fire(badge("b"), "drop", await dragOver("e", badge("b")));
		await settled();
		fire(header("Prod"), "drop", await dragOver("u2", header("Prod")));
		await settled();

		expect(toasts()).toEqual([]);
		expect(fetchHosts).toHaveBeenCalledTimes(2);
	});
});

describe("HostRail when the hosts did not load (#758)", () => {
	const alert = (): HTMLElement | null => root.querySelector(".rail-load-error[role='alert']");
	const retry = (): HTMLButtonElement => {
		const button = alert()?.querySelector("button");
		if (!button) throw new Error("no retry");
		return button;
	};

	it("says so where the hosts would be, the hub's reason on hover, with a retry", async () => {
		const { hostsStore, fetchHosts } = mountRail();
		hostsStore.hosts = [];
		hostsStore.error = "database is locked";
		await nextTick();

		expect(alert()?.textContent).toContain("Hosts not loaded");
		expect(alert()?.textContent).toContain("database is locked");
		expect(alert()?.title).toBe("database is locked");

		fetchHosts.mockClear();
		retry().click();
		expect(fetchHosts).toHaveBeenCalledOnce();

		hostsStore.error = null;
		await nextTick();
		expect(alert()).toBeNull();
	});

	it("keeps the hosts loaded before under it, and takes no second retry while one runs", async () => {
		const { hostsStore } = mountRail();
		hostsStore.error = "Could not reach the hub: Failed to fetch";
		hostsStore.loading = true;
		await nextTick();

		const first = root.querySelector(".rail-hosts")?.firstElementChild;
		expect(first?.classList.contains("rail-load-error")).toBe(true);
		expect(hostRows().flat()).toContain("a");
		expect(retry().disabled).toBe(true);
	});
});

describe("HostRail while the groups are not loaded (#758)", () => {
	function mountWithoutGroups() {
		const mounted = mountRail({ columns: 3 });
		mounted.hostsStore.hostGroups = [];
		return mounted;
	}

	it("keeps their hosts in reach under Unknown group, apart from the ungrouped ones", async () => {
		const { hostsStore } = mountWithoutGroups();
		await nextTick();

		expect(header("Unknown group").title).toContain("could not load");
		expect(hostRows()).toEqual([["local"], ["a", "b", "c"], ["d", "e"], ["u1", "u2"]]);
		badge("c").click();
		expect(hostsStore.selectedHostId).toBe("c");
	});

	it("takes no drop on their badges, which would take them out of their group", async () => {
		const { reorderHosts } = mountWithoutGroups();
		await nextTick();

		for (const from of ["e", "u1"]) {
			const data = await dragOver(from, badge("b"));
			expect(badge("b").querySelector(".drop-mark")).toBeNull();
			fire(badge("b"), "drop", data);
		}
		expect(reorderHosts).not.toHaveBeenCalled();
	});

	it("still lets one be dragged out of its group", async () => {
		const { moveHostToGroup } = mountWithoutGroups();
		await nextTick();

		fire(header("Ungrouped"), "drop", await dragOver("a", header("Ungrouped")));
		expect(moveHostToGroup).toHaveBeenCalledExactlyOnceWith("a", null);
	});
});

describe("HostRail footer", () => {
	/** The footer's buttons, row by row, by what they open. */
	function footerRows(): string[][] {
		return [...root.querySelectorAll(".rail-footer > .rail-row")].map((row) =>
			[...row.querySelectorAll("button")].map((b) => b.getAttribute("aria-label") ?? ""),
		);
	}

	// Read from the shortcut table the window runs them from (#631, #637).
	it("names the palette's and Settings' chords in its buttons' tooltips", () => {
		mountRail({ columns: 1 });
		const title = (label: string): string | null =>
			root.querySelector(`.rail-footer button[aria-label="${label}"]`)?.getAttribute("title") ??
			null;
		expect(title("Open command palette")).toBe(
			`Command palette (${shortcutLabel("palette.open")})`,
		);
		expect(title("Open settings panel")).toBe(`Settings (${shortcutLabel("settings.open")})`);
		expect(title("Open settings panel")).toBe("Settings (Ctrl+,)");
	});

	it("stacks its buttons in one column", () => {
		mountRail({ columns: 1 });
		expect(footerRows()).toEqual([
			["Open command palette"],
			["Open settings panel"],
			["Add new host"],
		]);
	});

	// AC-UI-LIST (#80): the Recordings button, its count, and "full". Mutation caught: a badge that does not follow the count.
	it("shows a Recordings button with their count while recordings wait", async () => {
		mountRail({ columns: 1 });
		expect(footerRows().flat()).not.toContain("Recordings, 2 waiting");
		recordingCount.value = 2;
		await nextTick();
		expect(footerRows()[0]).toEqual(["Recordings, 2 waiting"]);
		expect(root.querySelector(".rail-rec-badge")?.textContent?.trim()).toBe("2");
		recordingsFull.value = true;
		await nextTick();
		expect(root.querySelector(".rail-rec-badge")?.textContent?.trim()).toBe("full");
	});

	// Mutation caught: the button shown only while a row is listed, so a full
	// space held by a discard still being deleted reads nothing.
	it("keeps the Recordings button while the space is full, with no row listed", async () => {
		mountRail({ columns: 1 });
		recordingsFull.value = true;
		await nextTick();
		expect(footerRows()[0]).toEqual(["Recordings, full"]);
	});

	it("wraps its buttons in the same rows as the badges", async () => {
		mountRail({ columns: 3 });
		expect(footerRows()).toEqual([["Open command palette", "Open settings panel", "Add new host"]]);
		columns.value = 2;
		await nextTick();
		expect(footerRows()).toEqual([
			["Open command palette", "Open settings panel"],
			["Add new host"],
		]);
	});
});

// ─── The keyboard (#637) ─────────────────────────────────────────────────────

describe("HostRail keyboard", () => {
	/** The badges that take Tab. */
	function tabStops(): string[] {
		return [...root.querySelectorAll('.badge-wrapper[tabindex="0"]')].map(
			(el) => el.getAttribute("data-host-id") ?? "",
		);
	}

	function focused(): string | null {
		return document.activeElement?.getAttribute("data-host-id") ?? null;
	}

	/** Press `key` on the badge that has the keyboard, and let the rail move it. */
	async function press(key: string): Promise<void> {
		const target = document.activeElement ?? root;
		target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
		await nextTick();
		await nextTick();
	}

	it("is one zone, whose badges are its items", () => {
		mountRail({ columns: 3 });
		expect(rail().getAttribute("data-focus-zone")).toBe("rail");
		for (const el of root.querySelectorAll(".badge-wrapper")) {
			expect(el.hasAttribute("data-zone-item")).toBe(true);
			expect(el.getAttribute("role")).toBe("button");
		}
	});

	it("gives Tab to the selected host's badge only, or else to the first", async () => {
		const { hostsStore } = mountRail({ columns: 3 });
		expect(tabStops()).toEqual(["local"]);
		hostsStore.selectHost("d");
		await nextTick();
		expect(tabStops()).toEqual(["d"]);
		expect(badge("d").getAttribute("aria-pressed")).toBe("true");
	});

	it("in three columns, moves along the rows and across the group headers", async () => {
		mountRail({ columns: 3 });
		badge("a").focus();
		await press("ArrowRight");
		expect(focused()).toBe("b");
		await press("ArrowDown");
		expect(focused()).toBe("e");
		// Over the "Ungrouped" header, to the same column.
		await press("ArrowDown");
		expect(focused()).toBe("u2");
		await press("ArrowLeft");
		expect(focused()).toBe("u1");
		await press("ArrowUp");
		expect(focused()).toBe("d");
		await press("ArrowUp");
		expect(focused()).toBe("a");
		// Over the "Prod" header, to the local host alone on its row.
		await press("ArrowUp");
		expect(focused()).toBe("local");
		expect(tabStops()).toEqual(["local"]);
	});

	it("in one column, moves up and down, and not sideways", async () => {
		mountRail({ columns: 1 });
		badge("local").focus();
		await press("ArrowDown");
		expect(focused()).toBe("a");
		await press("ArrowRight");
		expect(focused()).toBe("a");
		await press("ArrowDown");
		await press("ArrowDown");
		expect(focused()).toBe("c");
		await press("End");
		expect(focused()).toBe("u2");
		await press("Home");
		expect(focused()).toBe("local");
	});

	it("passes over a folded group's badges", async () => {
		mountRail({ columns: 3 });
		header("Prod").click();
		await nextTick();
		badge("local").focus();
		await press("ArrowDown");
		expect(focused()).toBe("u1");
	});

	it("moves the keyboard without selecting, and selects on Enter or Space", async () => {
		const { hostsStore } = mountRail({ columns: 3 });
		const selectHost = vi.spyOn(hostsStore, "selectHost");
		badge("a").focus();
		await press("ArrowRight");
		expect(selectHost).not.toHaveBeenCalled();
		expect(tabStops()).toEqual(["b"]);
		await press("Enter");
		expect(selectHost).toHaveBeenLastCalledWith("b");
		await press("ArrowRight");
		await press(" ");
		expect(selectHost).toHaveBeenLastCalledWith("c");
	});

	it("gives Tab back to the selected host once the keyboard leaves", async () => {
		const { hostsStore } = mountRail({ columns: 3 });
		hostsStore.selectHost("a");
		await nextTick();
		badge("a").focus();
		await press("ArrowRight");
		expect(tabStops()).toEqual(["b"]);
		const outside = document.createElement("button");
		document.body.appendChild(outside);
		badge("b").dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: outside }));
		await nextTick();
		expect(tabStops()).toEqual(["a"]);
		outside.remove();
	});

	it.each([
		[DARK, "2px solid #61afef"],
		[LIGHT, "2px solid #2279b6"],
	])("draws the keyboard's ring from the theme: %s", (theme, ring) => {
		useThemeStore().applyTheme(BUNDLED_THEMES[theme]!);
		mountRail({ columns: 3 });
		expect(outlineOf(badge("b"))).not.toBe(ring);
		badge("a").focus();
		restyle();
		expect(outlineOf(badge("a"))).toBe(ring);
		expect(outlineOf(badge("b"))).not.toBe(ring);
	});
});
