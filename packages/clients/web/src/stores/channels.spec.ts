import { type ChannelCreatedMessage, ErrorCode } from "@lasterm/shared";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useChannelsStore } from "./channels.js";
import { useConfigStore } from "./config.js";
import { useHostsStore } from "./hosts.js";
import { useRecordingsStore } from "./recordings.js";
import { useSessionStore } from "./session.js";

// ---------------------------------------------------------------------------
// Stubs
// ---------------------------------------------------------------------------

const localStorageMap = new Map<string, string>();
vi.stubGlobal("localStorage", {
	getItem: (key: string) => localStorageMap.get(key) ?? null,
	setItem: (key: string, value: string) => localStorageMap.set(key, value),
	removeItem: (key: string) => localStorageMap.delete(key),
	clear: () => localStorageMap.clear(),
});

// fetch is called by fetchGroups — stub it to return a controllable response
const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

const COLLAPSED_KEY = "lasterm:collapsed-groups";

function makeGroupRow(id: string, name = "Group"): Record<string, unknown> {
	return {
		id,
		host_id: "host-1",
		name,
		sort_order: 0,
		created_at: "2026-01-01T00:00:00Z",
	};
}

function stubGroups(rows: Record<string, unknown>[]): void {
	mockFetch.mockImplementation((url: string) => {
		const body = url.includes("/api/groups") ? rows : [];
		return Promise.resolve({
			ok: true,
			json: () => Promise.resolve(body),
		});
	});
}

/** Parse the collapsed map stored in localStorage, or return null if absent. */
function readCollapsedMap(): Record<string, boolean> | null {
	const raw = localStorage.getItem(COLLAPSED_KEY);
	if (raw === null) return null;
	return JSON.parse(raw) as Record<string, boolean>;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

beforeEach(() => {
	localStorageMap.clear();
	mockFetch.mockReset();
	setActivePinia(createPinia());
	// Seed auth token so fetchGroups doesn't early-return (TOKEN_KEY = "lasterm_token")
	localStorageMap.set("lasterm_token", "test-token");
});

afterEach(() => {
	vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// toggleGroupCollapsed — persists to localStorage
// ---------------------------------------------------------------------------

// AC-UI-STATE-ORDER (#80): a host's channel rows say which of its terminals
// record. Mutation caught: fetchChannels not merging recording_id.
describe("useChannelsStore — recordings in the channel rows", () => {
	it("merges each row's recording_id into the recordings store", async () => {
		mockFetch.mockImplementation((url: string) => {
			const body = url.includes("/api/channels")
				? [
						{
							id: "ch-1",
							session_id: "s",
							cols: 80,
							rows: 24,
							status: "live",
							recording_id: "01RECROW",
						},
						{ id: "ch-2", session_id: "s", cols: 80, rows: 24, status: "live", recording_id: null },
					]
				: url.includes("/api/recordings")
					? { recordings: [], used_bytes: 0, cap_bytes: 0 }
					: [];
			return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
		});
		const recordings = useRecordingsStore();
		recordings.open = new Map([
			[
				"ch-2",
				{
					recordingId: "01RECGONE",
					title: "t",
					hostLabel: "h",
					startedAt: "2026-11-22T10:00:00.000Z",
				},
			],
		]);
		await useChannelsStore().fetchChannels("host-1");
		expect(recordings.open.get("ch-1")?.recordingId).toBe("01RECROW");
		expect(recordings.open.has("ch-2")).toBe(false);
	});
});

describe("useChannelsStore — toggleGroupCollapsed", () => {
	it("persists collapsed=true for a group on first toggle", async () => {
		stubGroups([makeGroupRow("g1")]);
		const store = useChannelsStore();
		await store.fetchChannels("host-1");

		store.toggleGroupCollapsed("g1");

		const map = readCollapsedMap();
		expect(map).not.toBeNull();
		expect(map?.g1).toBe(true);
	});

	it("persists collapsed=false on second toggle (expand)", async () => {
		stubGroups([makeGroupRow("g1")]);
		const store = useChannelsStore();
		await store.fetchChannels("host-1");

		store.toggleGroupCollapsed("g1"); // collapse
		store.toggleGroupCollapsed("g1"); // expand

		const map = readCollapsedMap();
		expect(map?.g1).toBe(false);
	});

	it("restores collapsed state when fetchGroups is called", async () => {
		// Pre-seed localStorage with a collapsed group
		localStorageMap.set(COLLAPSED_KEY, JSON.stringify({ g1: true }));

		stubGroups([makeGroupRow("g1"), makeGroupRow("g2")]);
		const store = useChannelsStore();
		await store.fetchChannels("host-1");

		const g1 = store.groups.find((g) => g.id === "g1");
		const g2 = store.groups.find((g) => g.id === "g2");
		expect(g1?.collapsed).toBe(true);
		expect(g2?.collapsed).toBe(false);
	});

	it("does not affect __general__ entry when toggling a real group", async () => {
		localStorageMap.set(COLLAPSED_KEY, JSON.stringify({ __general__: true }));
		stubGroups([makeGroupRow("g1")]);
		const store = useChannelsStore();
		await store.fetchChannels("host-1");

		store.toggleGroupCollapsed("g1");

		const map = readCollapsedMap();
		// __general__ must survive the group toggle unchanged
		expect(map?.__general__).toBe(true);
	});
});

// ---------------------------------------------------------------------------
// toggleGeneralCollapsed — persists to localStorage under __general__
// ---------------------------------------------------------------------------

describe("useChannelsStore — toggleGeneralCollapsed", () => {
	it("starts false by default", () => {
		const store = useChannelsStore();
		expect(store.generalCollapsed).toBe(false);
	});

	it("toggles generalCollapsed to true on first call", () => {
		const store = useChannelsStore();
		store.toggleGeneralCollapsed();
		expect(store.generalCollapsed).toBe(true);
	});

	it("toggles back to false on second call", () => {
		const store = useChannelsStore();
		store.toggleGeneralCollapsed();
		store.toggleGeneralCollapsed();
		expect(store.generalCollapsed).toBe(false);
	});

	it("writes __general__=true to localStorage on collapse", () => {
		const store = useChannelsStore();
		store.toggleGeneralCollapsed();

		const map = readCollapsedMap();
		expect(map).not.toBeNull();
		expect(map?.__general__).toBe(true);
	});

	it("writes __general__=false to localStorage on expand", () => {
		const store = useChannelsStore();
		store.toggleGeneralCollapsed(); // collapse
		store.toggleGeneralCollapsed(); // expand

		const map = readCollapsedMap();
		expect(map?.__general__).toBe(false);
	});

	it("does not overwrite other group entries in localStorage", () => {
		localStorageMap.set(COLLAPSED_KEY, JSON.stringify({ g1: true, g2: false }));
		const store = useChannelsStore();
		store.toggleGeneralCollapsed();

		const map = readCollapsedMap();
		expect(map?.g1).toBe(true);
		expect(map?.g2).toBe(false);
		expect(map?.__general__).toBe(true);
	});

	it("restores generalCollapsed=true from localStorage after fetchGroups", async () => {
		localStorageMap.set(COLLAPSED_KEY, JSON.stringify({ __general__: true }));
		stubGroups([]);
		const store = useChannelsStore();
		await store.fetchChannels("host-1");
		expect(store.generalCollapsed).toBe(true);
	});

	it("restores generalCollapsed=false when __general__ is absent from localStorage", async () => {
		localStorageMap.set(COLLAPSED_KEY, JSON.stringify({ g1: true }));
		stubGroups([]);
		const store = useChannelsStore();
		await store.fetchChannels("host-1");
		expect(store.generalCollapsed).toBe(false);
	});

	it("handles corrupt localStorage gracefully — defaults to false", async () => {
		localStorageMap.set(COLLAPSED_KEY, "not-valid-json{{{");
		stubGroups([]);
		const store = useChannelsStore();
		await store.fetchChannels("host-1");
		expect(store.generalCollapsed).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// fetchChannels — stale state cleared on startup (STATE_SYNC race fix)
// ---------------------------------------------------------------------------

describe("useChannelsStore — fetchChannels clears stale state", () => {
	function makeChannelRow(
		id: string,
		status: "live" | "dead" | "connecting" = "live",
	): Record<string, unknown> {
		return {
			id,
			session_id: "sess-1",
			shell: "/bin/bash",
			cols: 80,
			rows: 24,
			status,
			created_at: "2026-01-01T00:00:00Z",
			updated_at: "2026-01-01T00:00:00Z",
		};
	}

	function stubChannelsAndGroups(
		channels: Record<string, unknown>[],
		groups: Record<string, unknown>[] = [],
	): void {
		mockFetch.mockImplementation((url: string) => {
			const body = url.includes("/api/groups") ? groups : channels;
			return Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
		});
	}

	it("clears channels when switching hosts so STATE_SYNC buffers", async () => {
		// Simulate existing state for host-1
		stubChannelsAndGroups([makeChannelRow("ch-1")]);
		const store = useChannelsStore();
		await store.fetchChannels("host-1");
		expect(store.channels).toHaveLength(1);

		// Switch to host-2 — channels must be cleared at the start
		let capturedChannelsLength: number | null = null;
		stubChannelsAndGroups([makeChannelRow("ch-2")]);
		const origFetch = mockFetch.getMockImplementation();
		mockFetch.mockImplementation(async (url: string) => {
			capturedChannelsLength = store.channels.length;
			return origFetch?.(url);
		});

		await store.fetchChannels("host-2");

		// channels must have been [] when the REST call started (host changed)
		expect(capturedChannelsLength).toBe(0);
		expect(store.channels).toHaveLength(1);
	});

	it("keeps existing channels when refreshing same host", async () => {
		stubChannelsAndGroups([makeChannelRow("ch-1")]);
		const store = useChannelsStore();
		await store.fetchChannels("host-1");
		expect(store.channels).toHaveLength(1);

		// Refresh same host — channels must NOT be cleared (tabs stay open)
		let capturedChannelsLength: number | null = null;
		const origFetch = mockFetch.getMockImplementation();
		mockFetch.mockImplementation(async (url: string) => {
			capturedChannelsLength = store.channels.length;
			return origFetch?.(url);
		});

		await store.fetchChannels("host-1");

		expect(capturedChannelsLength).toBe(1);
		expect(store.channels).toHaveLength(1);
	});

	it("keeps the archival reason from STATE_SYNC when it arrives before fetchChannels completes", async () => {
		// Controlled promise to pause the REST response mid-flight
		let resolveChannels!: (v: unknown) => void;
		const channelsPromise = new Promise((r) => {
			resolveChannels = r;
		});

		mockFetch.mockImplementation((url: string) => {
			if (url.includes("/api/groups")) {
				return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
			}
			// Channels response is held until we release it
			return channelsPromise.then(() => ({
				ok: true,
				json: () => Promise.resolve([makeChannelRow("ch-1", "live")]),
			}));
		});

		const store = useChannelsStore();
		const fetchPromise = store.fetchChannels("host-1");

		// STATE_SYNC arrives while channels.value is still [] (REST not yet complete)
		// hub says ch-1 is "dead"
		store.applyStateSync([
			{
				channelId: "ch-1",
				sessionId: "sess-1",
				status: "dead",
				endReason: "ssh_daemon_detached",
			},
		]);

		// Release the REST response
		resolveChannels(undefined);
		await fetchPromise;

		// STATE_SYNC's "dead" status must win over REST's "live" status
		expect(store.channels).toHaveLength(1);
		expect(store.channels[0]).toMatchObject({ status: "dead", endReason: "ssh_daemon_detached" });
	});

	it("marks channels absent from STATE_SYNC as dead via lastSyncIds", async () => {
		let resolveChannels!: (v: unknown) => void;
		const channelsPromise = new Promise((r) => {
			resolveChannels = r;
		});

		mockFetch.mockImplementation((url: string) => {
			if (url.includes("/api/groups")) {
				return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
			}
			return channelsPromise.then(() => ({
				ok: true,
				json: () =>
					Promise.resolve([makeChannelRow("ch-1", "live"), makeChannelRow("ch-2", "live")]),
			}));
		});

		const store = useChannelsStore();
		const fetchPromise = store.fetchChannels("host-1");

		// STATE_SYNC only knows about ch-1 — ch-2 has been lost by the hub
		store.applyStateSync([{ channelId: "ch-1", sessionId: "sess-1", status: "live" }]);

		resolveChannels(undefined);
		await fetchPromise;

		expect(store.channels).toHaveLength(2);
		const ch1 = store.channels.find((c) => c.id === "ch-1");
		const ch2 = store.channels.find((c) => c.id === "ch-2");
		expect(ch1?.status).toBe("live");
		// ch-2 is absent from STATE_SYNC → must be marked dead
		expect(ch2?.status).toBe("dead");
	});

	it("applies STATE_SYNC status when it arrives after fetchChannels completes", async () => {
		stubChannelsAndGroups([makeChannelRow("ch-1", "live")]);
		const store = useChannelsStore();
		await store.fetchChannels("host-1");

		// STATE_SYNC arrives after fetchChannels — channels.value is populated
		// so applyStateSync applies directly
		store.applyStateSync([{ channelId: "ch-1", sessionId: "sess-1", status: "dead" }]);

		expect(store.channels[0]?.status).toBe("dead");
	});

	it("does not carry stale channels into a new host fetch", async () => {
		stubChannelsAndGroups([makeChannelRow("ch-old", "live")]);
		const store = useChannelsStore();
		await store.fetchChannels("host-1");
		expect(store.channels.map((c) => c.id)).toContain("ch-old");

		// Switch to a different host — ch-old must not appear
		stubChannelsAndGroups([makeChannelRow("ch-new", "live")]);
		await store.fetchChannels("host-2");

		expect(store.channels.map((c) => c.id)).not.toContain("ch-old");
		expect(store.channels.map((c) => c.id)).toContain("ch-new");
	});
});

// ---------------------------------------------------------------------------
// spawnChannel — autoGroup behaviour
// ---------------------------------------------------------------------------

describe("useChannelsStore — fetchChannelIndex", () => {
	function row(id: string, hostId: string | null, title: string): Record<string, unknown> {
		return {
			id,
			session_id: "sess-1",
			host_id: hostId,
			display_title: title,
			shell: "/bin/bash",
			cols: 80,
			rows: 24,
			status: "live",
			created_at: "2026-01-01T00:00:00Z",
			updated_at: "2026-01-01T00:00:00Z",
		};
	}

	it("indexes every channel by host, whichever host is loaded", async () => {
		mockFetch.mockImplementation(() =>
			Promise.resolve({
				ok: true,
				json: () => Promise.resolve([row("ch-1", "host-1", "vim"), row("ch-2", "host-2", "htop")]),
			}),
		);
		const store = useChannelsStore();
		await store.fetchChannelIndex();

		expect(store.channelIndex.get("ch-1")).toEqual({ hostId: "host-1", displayTitle: "vim" });
		expect(store.channelIndex.get("ch-2")).toEqual({ hostId: "host-2", displayTitle: "htop" });
		// The host map is what the tab bar marks with.
		expect(store.channelHostMap.get("ch-2")).toBe("host-2");
	});

	it("still says which terminals are welcome or renamed once their host leaves the view", async () => {
		mockFetch.mockImplementation((url: string) =>
			Promise.resolve({
				ok: true,
				json: () =>
					Promise.resolve(
						String(url).endsWith("host_id=host-1")
							? [
									{ ...row("ch-1", "host-1", "vim"), is_welcome: true },
									{ ...row("ch-2", "host-1", "mine"), title: "mine" },
								]
							: [],
					),
			}),
		);
		const store = useChannelsStore();
		await store.fetchChannels("host-1");
		await store.fetchChannels("host-2");

		expect([store.isWelcome("ch-1"), store.isWelcome("ch-2")]).toEqual([true, false]);
		expect([store.hasOwnTitle("ch-1"), store.hasOwnTitle("ch-2")]).toEqual([false, true]);
	});

	it("skips a row with no host rather than indexing it under nothing", async () => {
		mockFetch.mockImplementation(() =>
			Promise.resolve({
				ok: true,
				json: () => Promise.resolve([row("ch-3", null, "orphan")]),
			}),
		);
		const store = useChannelsStore();
		await store.fetchChannelIndex();

		expect(store.channelIndex.has("ch-3")).toBe(false);
	});

	it("leaves the index alone when the hub refuses the listing", async () => {
		mockFetch.mockImplementation(() =>
			Promise.resolve({ ok: true, json: () => Promise.resolve([row("ch-4", "host-1", "kept")]) }),
		);
		const store = useChannelsStore();
		await store.fetchChannelIndex();

		mockFetch.mockImplementation(() => Promise.resolve({ ok: false, status: 503 }));
		await store.fetchChannelIndex();

		expect(store.channelIndex.get("ch-4")?.displayTitle).toBe("kept");
	});

	describe("a title set while the fetch is in flight (#1128)", () => {
		/** An index fetch whose (older) response waits for `release`. */
		function fetchingIndex(store: ReturnType<typeof useChannelsStore>, rows: unknown[]) {
			let release!: () => void;
			const held = new Promise<void>((r) => {
				release = r;
			});
			mockFetch.mockImplementation(() =>
				held.then(() => ({ ok: true, json: () => Promise.resolve(rows) })),
			);
			return { fetching: store.fetchChannelIndex(), release };
		}

		it("keeps the title set for a channel the index already held", async () => {
			mockFetch.mockImplementation(() =>
				Promise.resolve({ ok: true, json: () => Promise.resolve([row("ch-1", "host-2", "old")]) }),
			);
			const store = useChannelsStore();
			await store.fetchChannelIndex();

			const { fetching, release } = fetchingIndex(store, [row("ch-1", "host-2", "old")]);
			store.setDisplayTitle("ch-1", "new");
			release();
			await fetching;

			expect(store.channelIndex.get("ch-1")?.displayTitle).toBe("new");
		});

		it("keeps the title set for a channel the index did not hold yet", async () => {
			const store = useChannelsStore();
			const { fetching, release } = fetchingIndex(store, [row("ch-1", "host-2", "old")]);
			store.setDisplayTitle("ch-1", "first");
			store.setDisplayTitle("ch-1", "newest");
			release();
			await fetching;

			expect(store.channelIndex.get("ch-1")?.displayTitle).toBe("newest");
		});

		it("leaves a title set for a channel the response does not list out of the index", async () => {
			const store = useChannelsStore();
			const { fetching, release } = fetchingIndex(store, [row("ch-1", "host-2", "old")]);
			store.setDisplayTitle("ch-unlisted", "x");
			release();
			await fetching;

			expect(store.channelIndex.has("ch-unlisted")).toBe(false);
		});

		it("does not carry the title into a later fetch, which reads the hub's newer one", async () => {
			const store = useChannelsStore();
			const { fetching, release } = fetchingIndex(store, [row("ch-1", "host-2", "old")]);
			store.setDisplayTitle("ch-1", "heard");
			release();
			await fetching;

			mockFetch.mockImplementation(() =>
				Promise.resolve({
					ok: true,
					json: () => Promise.resolve([row("ch-1", "host-2", "hub says")]),
				}),
			);
			await store.fetchChannelIndex();

			expect(store.channelIndex.get("ch-1")?.displayTitle).toBe("hub says");
		});

		it("keeps the title when the older of two overlapping fetches resolves last", async () => {
			const store = useChannelsStore();
			const releases: Array<() => void> = [];
			mockFetch.mockImplementation(
				() =>
					new Promise((resolve) => {
						releases.push(() =>
							resolve({ ok: true, json: () => Promise.resolve([row("ch-1", "host-2", "old")]) }),
						);
					}),
			);
			const older = store.fetchChannelIndex();
			const newer = store.fetchChannelIndex();
			store.setDisplayTitle("ch-1", "new");
			releases[1]?.();
			await newer;
			releases[0]?.();
			await older;

			expect(store.channelIndex.get("ch-1")?.displayTitle).toBe("new");
		});

		describe("a creation heard during the fetch", () => {
			function created(extra: Record<string, unknown>) {
				return {
					type: "CHANNEL_CREATED",
					channelId: "ch-1",
					sessionId: "sess-new",
					hostId: "host-9",
					cols: 80,
					rows: 24,
					status: "live",
					createdAt: "2026-11-21T00:01:00Z",
					updatedAt: "2026-11-21T00:02:00Z",
					...extra,
				} as unknown as Parameters<ReturnType<typeof useChannelsStore>["handleChannelCreated"]>[0];
			}

			it("replaces a title heard before it with the title it tells", async () => {
				const store = useChannelsStore();
				const { fetching, release } = fetchingIndex(store, [row("ch-1", "host-9", "created")]);
				store.setDisplayTitle("ch-1", "before the creation");
				store.handleChannelCreated(created({ displayTitle: "created" }));
				release();
				await fetching;

				expect(store.channelIndex.get("ch-1")?.displayTitle).toBe("created");
			});

			it("drops a title heard before it when it tells none", async () => {
				const store = useChannelsStore();
				const { fetching, release } = fetchingIndex(store, [row("ch-1", "host-9", "hub says")]);
				store.setDisplayTitle("ch-1", "before the creation");
				store.handleChannelCreated(created({}));
				release();
				await fetching;

				expect(store.channelIndex.get("ch-1")?.displayTitle).toBe("hub says");
			});

			it("keeps a title heard after it", async () => {
				const store = useChannelsStore();
				const { fetching, release } = fetchingIndex(store, [row("ch-1", "host-9", "created")]);
				store.handleChannelCreated(created({ displayTitle: "created" }));
				store.setDisplayTitle("ch-1", "after the creation");
				release();
				await fetching;

				expect(store.channelIndex.get("ch-1")?.displayTitle).toBe("after the creation");
			});
		});

		describe("overlapping fetches (#1133)", () => {
			/** Fetches whose responses wait: `answer(i, rows)` releases the i-th request. */
			function heldRequests() {
				const answers: Array<(rows: unknown[]) => void> = [];
				mockFetch.mockImplementation(
					() =>
						new Promise((resolve) => {
							answers.push((rows) => resolve({ ok: true, json: () => Promise.resolve(rows) }));
						}),
				);
				return answers;
			}

			it("keeps a channel listed by the newer fetch when the older response resolves last", async () => {
				const store = useChannelsStore();
				const answers = heldRequests();
				const older = store.fetchChannelIndex();
				const newer = store.fetchChannelIndex();
				answers[1]?.([row("ch-1", "host-2", "one"), row("ch-new", "host-2", "created")]);
				await newer;
				answers[0]?.([row("ch-1", "host-2", "one")]);
				await older;

				expect(store.channelIndex.get("ch-new")).toEqual({
					hostId: "host-2",
					displayTitle: "created",
				});
				expect(store.channelHostMap.get("ch-new")).toBe("host-2");
			});

			it("keeps the newer fetch's metadata when the older response resolves last", async () => {
				const store = useChannelsStore();
				const answers = heldRequests();
				const older = store.fetchChannelIndex();
				const newer = store.fetchChannelIndex();
				answers[1]?.([row("ch-1", "host-2", "newer title")]);
				await newer;
				answers[0]?.([row("ch-1", "host-2", "older title")]);
				await older;

				expect(store.channelIndex.get("ch-1")?.displayTitle).toBe("newer title");
			});

			it("still applies the newest response when the older one resolves first", async () => {
				const store = useChannelsStore();
				const answers = heldRequests();
				const older = store.fetchChannelIndex();
				const newer = store.fetchChannelIndex();
				answers[0]?.([row("ch-1", "host-2", "one")]);
				await older;
				answers[1]?.([row("ch-1", "host-2", "one"), row("ch-new", "host-2", "created")]);
				await newer;

				expect([...store.channelIndex.keys()].sort()).toEqual(["ch-1", "ch-new"]);
			});

			it("applies a title heard during both fetches on the response that is kept", async () => {
				const store = useChannelsStore();
				const answers = heldRequests();
				const older = store.fetchChannelIndex();
				const newer = store.fetchChannelIndex();
				store.setDisplayTitle("ch-1", "heard");
				answers[1]?.([row("ch-1", "host-2", "read before the title")]);
				await newer;
				answers[0]?.([row("ch-1", "host-2", "stale")]);
				await older;

				expect(store.channelIndex.get("ch-1")?.displayTitle).toBe("heard");
			});

			it("applies the older response when the newer fetch is refused", async () => {
				const store = useChannelsStore();
				const responses: Array<(r: unknown) => void> = [];
				mockFetch.mockImplementation(
					() =>
						new Promise((resolve) => {
							responses.push(resolve);
						}),
				);
				const older = store.fetchChannelIndex();
				const newer = store.fetchChannelIndex();
				responses[1]?.({ ok: false, status: 503 });
				await newer;
				responses[0]?.({
					ok: true,
					json: () => Promise.resolve([row("ch-new", "host-2", "created")]),
				});
				await older;

				expect(store.channelIndex.get("ch-new")).toEqual({
					hostId: "host-2",
					displayTitle: "created",
				});
			});

			it("keeps a title heard before an ignored response for the fetch still in flight", async () => {
				const store = useChannelsStore();
				const answers = heldRequests();
				const first = store.fetchChannelIndex();
				const second = store.fetchChannelIndex();
				const third = store.fetchChannelIndex();
				answers[1]?.([row("ch-1", "host-2", "second")]);
				await second;
				store.setDisplayTitle("ch-1", "heard");
				answers[0]?.([row("ch-1", "host-2", "stale")]);
				await first;
				answers[2]?.([row("ch-1", "host-2", "read before the title")]);
				await third;

				expect(store.channelIndex.get("ch-1")?.displayTitle).toBe("heard");
			});

			it("applies the older response when the newer one is not a listing", async () => {
				const store = useChannelsStore();
				const responses: Array<(r: unknown) => void> = [];
				mockFetch.mockImplementation(
					() =>
						new Promise((resolve) => {
							responses.push(resolve);
						}),
				);
				const older = store.fetchChannelIndex();
				const newer = store.fetchChannelIndex();
				responses[1]?.({ ok: true, json: () => Promise.resolve([null]) });
				await newer;
				responses[0]?.({
					ok: true,
					json: () => Promise.resolve([row("ch-new", "host-2", "created")]),
				});
				await older;

				expect(store.channelIndex.get("ch-new")?.displayTitle).toBe("created");
			});

			it("keeps a title heard while only the ignored older fetch was in flight out of the next one", async () => {
				const store = useChannelsStore();
				const answers = heldRequests();
				const older = store.fetchChannelIndex();
				const newer = store.fetchChannelIndex();
				answers[1]?.([row("ch-1", "host-2", "one")]);
				await newer;
				store.setDisplayTitle("ch-1", "heard late");
				answers[0]?.([row("ch-1", "host-2", "stale")]);
				await older;

				mockFetch.mockImplementation(() =>
					Promise.resolve({
						ok: true,
						json: () => Promise.resolve([row("ch-1", "host-2", "hub says")]),
					}),
				);
				await store.fetchChannelIndex();

				expect(store.channelIndex.get("ch-1")?.displayTitle).toBe("hub says");
			});
		});

		it("does not carry the title out of a fetch the hub refused", async () => {
			const store = useChannelsStore();
			let release!: () => void;
			const held = new Promise<void>((r) => {
				release = r;
			});
			mockFetch.mockImplementation(() => held.then(() => ({ ok: false, status: 503 })));
			const refused = store.fetchChannelIndex();
			store.setDisplayTitle("ch-1", "heard");
			release();
			await refused;

			mockFetch.mockImplementation(() =>
				Promise.resolve({
					ok: true,
					json: () => Promise.resolve([row("ch-1", "host-2", "hub says")]),
				}),
			);
			await store.fetchChannelIndex();

			expect(store.channelIndex.get("ch-1")?.displayTitle).toBe("hub says");
		});
	});

	describe("a host list committed while the fetch is in flight (#1148)", () => {
		/**
		 * The index request waits for `release`; the host list (`host_id=`) and the
		 * groups answer at once.
		 */
		function holdingIndex(hostRows: unknown[], indexRows: unknown[]) {
			let release!: () => void;
			const held = new Promise<void>((r) => {
				release = r;
			});
			mockFetch.mockImplementation((url: string) => {
				if (url.includes("/api/groups")) {
					return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
				}
				if (url.includes("host_id=")) {
					return Promise.resolve({ ok: true, json: () => Promise.resolve(hostRows) });
				}
				return held.then(() => ({ ok: true, json: () => Promise.resolve(indexRows) }));
			});
			return release;
		}

		it("keeps a channel the host list listed and the older index response does not", async () => {
			const store = useChannelsStore();
			const release = holdingIndex(
				[row("ch-1", "host-1", "one"), row("ch-new", "host-1", "created")],
				[row("ch-1", "host-1", "one")],
			);
			const fetching = store.fetchChannelIndex();
			await store.fetchChannels("host-1");
			release();
			await fetching;

			expect(store.channelIndex.get("ch-new")).toEqual({
				hostId: "host-1",
				displayTitle: "created",
			});
			expect(store.channelHostMap.get("ch-new")).toBe("host-1");
		});

		it("keeps the title the host list carries over the older index response's", async () => {
			const store = useChannelsStore();
			const release = holdingIndex(
				[row("ch-1", "host-1", "recent")],
				[row("ch-1", "host-1", "old")],
			);
			const fetching = store.fetchChannelIndex();
			await store.fetchChannels("host-1");
			release();
			await fetching;

			expect(store.channelIndex.get("ch-1")?.displayTitle).toBe("recent");
		});

		it("keeps the rows of other hosts the index response lists", async () => {
			const store = useChannelsStore();
			const release = holdingIndex(
				[row("ch-1", "host-1", "one")],
				[row("ch-1", "host-1", "one"), row("ch-2", "host-2", "htop")],
			);
			const fetching = store.fetchChannelIndex();
			await store.fetchChannels("host-1");
			release();
			await fetching;

			expect(store.channelIndex.get("ch-2")).toEqual({ hostId: "host-2", displayTitle: "htop" });
		});

		it("lets a title set after the host list committed go over what the list carried", async () => {
			const store = useChannelsStore();
			const release = holdingIndex(
				[row("ch-1", "host-1", "listed")],
				[row("ch-1", "host-1", "old")],
			);
			const fetching = store.fetchChannelIndex();
			await store.fetchChannels("host-1");
			store.setDisplayTitle("ch-1", "set later");
			release();
			await fetching;

			expect(store.channelIndex.get("ch-1")?.displayTitle).toBe("set later");
		});

		it("does not carry what the list published into a later index fetch", async () => {
			const store = useChannelsStore();
			const release = holdingIndex(
				[row("ch-1", "host-1", "listed")],
				[row("ch-1", "host-1", "old")],
			);
			const fetching = store.fetchChannelIndex();
			await store.fetchChannels("host-1");
			release();
			await fetching;

			mockFetch.mockImplementation(() =>
				Promise.resolve({
					ok: true,
					json: () => Promise.resolve([row("ch-1", "host-1", "hub says")]),
				}),
			);
			await store.fetchChannelIndex();

			expect(store.channelIndex.get("ch-1")?.displayTitle).toBe("hub says");
		});

		it("does not keep a channel only the earlier host list published once a later fetch omits it", async () => {
			const store = useChannelsStore();
			const release = holdingIndex(
				[row("ch-new", "host-1", "created")],
				[row("ch-1", "host-1", "old")],
			);
			const fetching = store.fetchChannelIndex();
			await store.fetchChannels("host-1");
			release();
			await fetching;

			mockFetch.mockImplementation(() =>
				Promise.resolve({ ok: true, json: () => Promise.resolve([row("ch-1", "host-1", "old")]) }),
			);
			await store.fetchChannelIndex();

			expect(store.channelIndex.has("ch-new")).toBe(false);
		});

		it("lets an index fetch started after the host list's request keep its newer rows", async () => {
			const store = useChannelsStore();
			let releaseGroups!: () => void;
			const groupsHeld = new Promise<void>((r) => {
				releaseGroups = r;
			});
			let answerIndex!: (rows: unknown[]) => void;
			mockFetch.mockImplementation((url: string) => {
				if (url.includes("/api/groups")) {
					return groupsHeld.then(() => ({ ok: true, json: () => Promise.resolve([]) }));
				}
				if (url.includes("host_id=")) {
					return Promise.resolve({
						ok: true,
						json: () => Promise.resolve([row("ch-1", "host-1", "read first")]),
					});
				}
				return new Promise((resolve) => {
					answerIndex = (rows) => resolve({ ok: true, json: () => Promise.resolve(rows) });
				});
			});
			const listing = store.fetchChannels("host-1");
			const indexing = store.fetchChannelIndex();
			releaseGroups();
			await listing;
			answerIndex([row("ch-1", "host-1", "read later")]);
			await indexing;

			expect(store.channelIndex.get("ch-1")?.displayTitle).toBe("read later");
		});

		it("drops what the host list published for a channel deleted since", async () => {
			const store = useChannelsStore();
			let answerIndex!: (rows: unknown[]) => void;
			mockFetch.mockImplementation((url: string, init?: { method?: string }) => {
				if (init?.method === "DELETE") {
					return Promise.resolve({
						ok: true,
						json: () => Promise.resolve({ purged_ids: ["ch-gone"] }),
					});
				}
				if (url.includes("/api/groups")) {
					return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
				}
				if (url.includes("host_id=")) {
					return Promise.resolve({
						ok: true,
						json: () => Promise.resolve([row("ch-gone", "host-1", "gone")]),
					});
				}
				return new Promise((resolve) => {
					answerIndex = (rows) => resolve({ ok: true, json: () => Promise.resolve(rows) });
				});
			});
			const indexing = store.fetchChannelIndex();
			await store.fetchChannels("host-1");
			expect(await store.deleteChannel("ch-gone")).toBe(true);
			answerIndex([]);
			await indexing;

			expect(store.channelIndex.has("ch-gone")).toBe(false);
		});

		it("drops what an earlier list of the host published for a channel a later list omits", async () => {
			const store = useChannelsStore();
			let hostRows: unknown[] = [row("ch-a", "host-1", "a"), row("ch-b", "host-1", "b")];
			let answerIndex!: (rows: unknown[]) => void;
			mockFetch.mockImplementation((url: string) => {
				if (url.includes("/api/groups")) {
					return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
				}
				if (url.includes("host_id=")) {
					return Promise.resolve({ ok: true, json: () => Promise.resolve(hostRows) });
				}
				return new Promise((resolve) => {
					answerIndex = (rows) => resolve({ ok: true, json: () => Promise.resolve(rows) });
				});
			});
			const indexing = store.fetchChannelIndex();
			await store.fetchChannels("host-1");
			hostRows = [row("ch-b", "host-1", "b")];
			await store.fetchChannels("host-1");
			answerIndex([]);
			await indexing;

			expect([...store.channelIndex.keys()]).toEqual(["ch-b"]);
		});

		describe("with two index fetches in flight", () => {
			/** Two index requests that wait, each answered by its own call; the host list answers at once. */
			function twoIndexRequests(hostRows: unknown[]) {
				const answers: Array<(rows: unknown[]) => void> = [];
				mockFetch.mockImplementation((url: string) => {
					if (url.includes("/api/groups")) {
						return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
					}
					if (url.includes("host_id=")) {
						return Promise.resolve({ ok: true, json: () => Promise.resolve(hostRows) });
					}
					return new Promise((resolve) => {
						answers.push((rows) => resolve({ ok: true, json: () => Promise.resolve(rows) }));
					});
				});
				return answers;
			}

			it("keeps the listed channel when the older response is taken first", async () => {
				const store = useChannelsStore();
				const answers = twoIndexRequests([row("ch-new", "host-1", "created")]);
				const older = store.fetchChannelIndex();
				const newer = store.fetchChannelIndex();
				await store.fetchChannels("host-1");
				answers[0]?.([row("ch-1", "host-1", "old")]);
				await older;

				expect(store.channelIndex.get("ch-new")).toEqual({
					hostId: "host-1",
					displayTitle: "created",
				});

				answers[1]?.([row("ch-1", "host-1", "old")]);
				await newer;

				expect(store.channelIndex.get("ch-new")).toEqual({
					hostId: "host-1",
					displayTitle: "created",
				});
			});

			it("keeps the listed channel when the newer response is taken first", async () => {
				const store = useChannelsStore();
				const answers = twoIndexRequests([row("ch-new", "host-1", "created")]);
				const older = store.fetchChannelIndex();
				const newer = store.fetchChannelIndex();
				await store.fetchChannels("host-1");
				answers[1]?.([row("ch-1", "host-1", "old")]);
				await newer;

				expect(store.channelIndex.get("ch-new")).toEqual({
					hostId: "host-1",
					displayTitle: "created",
				});

				answers[0]?.([row("ch-1", "host-1", "old")]);
				await older;

				expect(store.channelIndex.get("ch-new")).toEqual({
					hostId: "host-1",
					displayTitle: "created",
				});
			});
		});
	});
});

// ---------------------------------------------------------------------------
// Why a terminal ended, for a pane that finds it ended (#592)
// ---------------------------------------------------------------------------

// A pane that finds its terminal ended, at a launch, a reload or an attach,
// heard no report of the end. It reads here whether the hub ended it on
// purpose: from the hub's last report or STATE_SYNC, else the list of the host
// in view, else the index of every host.
describe("useChannelsStore — endReasonOf (#592)", () => {
	function row(
		id: string,
		status: string,
		endReason?: string,
		hostId = "host-1",
	): Record<string, unknown> {
		return {
			id,
			session_id: "sess-1",
			host_id: hostId,
			display_title: id,
			shell: "/bin/bash",
			cols: 80,
			rows: 24,
			status,
			...(endReason !== undefined && { end_reason: endReason }),
			created_at: "2026-01-01T00:00:00Z",
			updated_at: "2026-01-01T00:00:00Z",
		};
	}

	function listing(rows: Record<string, unknown>[]): void {
		mockFetch.mockImplementation((url: string) =>
			Promise.resolve({
				ok: true,
				json: () => Promise.resolve(url.includes("/api/groups") ? [] : rows),
			}),
		);
	}

	it("reads it from the list of the host in view", async () => {
		listing([
			row("killed", "dead", "killed"),
			row("stopped", "dead", "stopped"),
			row("exited", "dead"),
			row("running", "live"),
		]);
		const store = useChannelsStore();
		await store.fetchChannels("host-1");

		expect(store.endReasonOf("killed")).toBe("killed");
		expect(store.channels.find((c) => c.id === "killed")?.endReason).toBe("killed");
		expect(store.endReasonOf("stopped")).toBe("stopped");
		expect(store.endReasonOf("exited")).toBeUndefined();
		expect(store.endReasonOf("running")).toBeUndefined();
		expect(store.endReasonOf(null)).toBeUndefined();
	});

	// A tab over a terminal on a host not in view.
	it("reads it from the index, whichever host the terminal is on", async () => {
		listing([
			row("pi-killed", "dead", "killed", "host-pi"),
			row("pi-stopped", "dead", "stopped", "host-pi"),
			row("pi-exited", "dead", undefined, "host-pi"),
		]);
		const store = useChannelsStore();
		await store.fetchChannelIndex();

		expect(store.endReasonOf("pi-killed")).toBe("killed");
		expect(store.endReasonOf("pi-stopped")).toBe("stopped");
		expect(store.endReasonOf("pi-exited")).toBeUndefined();
		// A reason it does not know is none.
		listing([row("pi-odd", "dead", "something-else", "host-pi")]);
		await store.fetchChannelIndex();
		expect(store.endReasonOf("pi-odd")).toBeUndefined();
	});

	// The window was away, or had not loaded any list yet.
	it("reads it from the STATE_SYNC of its socket, which names the ones killed", () => {
		const store = useChannelsStore();
		store.applyStateSync([
			{ channelId: "running", sessionId: "s1", status: "live" },
			{ channelId: "killed", sessionId: "s0", status: "dead", endReason: "killed" },
		]);

		expect(store.reportOf("killed")).toEqual({ status: "dead", endReason: "killed" });
		expect(store.statusOf("killed")).toBe("dead");
		expect(store.endReasonOf("killed")).toBe("killed");
		expect(store.endReasonOf("running")).toBeUndefined();
	});

	// Heard dead for no reason before the socket went: why, it learns now.
	it("takes a STATE_SYNC saying why over a report that said it ended, as news", () => {
		const store = useChannelsStore();
		store.updateChannelStatus("killed", "dead");
		const before = store.reportOf("killed");

		store.applyStateSync([
			{ channelId: "killed", sessionId: "s0", status: "dead", endReason: "killed" },
		]);

		expect(store.reportOf("killed")).not.toBe(before);
		expect(store.endReasonOf("killed")).toBe("killed");
	});

	// Seen stopped as the agent was replaced: a later kill says more.
	it("takes a kill told over a stop it heard, and a report over what the list said", async () => {
		listing([row("ch", "dead", "stopped")]);
		const store = useChannelsStore();
		await store.fetchChannels("host-1");
		expect(store.endReasonOf("ch")).toBe("stopped");

		store.updateChannelStatus("ch", "dead", undefined, "killed");
		expect(store.endReasonOf("ch")).toBe("killed");
		expect(store.channels.find((c) => c.id === "ch")?.endReason).toBe("killed");
	});

	// The list was fetched when it had been killed; it was brought back since.
	it("goes when the hub says the terminal runs again, whatever the list said", async () => {
		listing([row("killed", "dead", "killed")]);
		const store = useChannelsStore();
		await store.fetchChannels("host-1");

		store.updateChannelStatus("killed", "live");
		expect(store.endReasonOf("killed")).toBeUndefined();
		expect(store.channels.find((c) => c.id === "killed")).not.toHaveProperty("endReason");

		// And an end after that says only what it says.
		store.updateChannelStatus("killed", "dead", 0);
		expect(store.endReasonOf("killed")).toBeUndefined();
		store.updateChannelStatus("killed", "dead", undefined, "killed");
		expect(store.endReasonOf("killed")).toBe("killed");
		expect(store.channels.find((c) => c.id === "killed")?.endReason).toBe("killed");
	});

	it("goes from the list when the terminal is brought back under its own id", async () => {
		listing([row("killed", "dead", "killed")]);
		const store = useChannelsStore();
		await store.fetchChannels("host-1");

		store.handleChannelCreated({
			type: "CHANNEL_CREATED",
			hostId: "host-1",
			channelId: "killed",
			sessionId: "sess-2",
			cols: 80,
			rows: 24,
			status: "live",
			displayTitle: "killed",
			createdAt: "2026-01-01T00:00:00Z",
			updatedAt: "2026-01-02T00:00:00Z",
		});

		expect(store.channels.find((c) => c.id === "killed")).not.toHaveProperty("endReason");
	});
});

describe("useChannelsStore — spawnChannel autoGroup", () => {
	function makeGroupRowWithOrder(
		id: string,
		name: string,
		sortOrder: number,
	): Record<string, unknown> {
		return {
			id,
			host_id: "host-1",
			name,
			sort_order: sortOrder,
			created_at: "2026-01-01T00:00:00Z",
		};
	}

	function setupWsClient(sentMessages: unknown[]): {
		on: ReturnType<typeof vi.fn>;
		send: ReturnType<typeof vi.fn>;
	} {
		const listeners = new Map<string, ((msg: unknown) => void)[]>();
		const on = vi.fn((type: string, cb: (msg: unknown) => void) => {
			if (!listeners.has(type)) listeners.set(type, []);
			listeners.get(type)?.push(cb);
			return () => {
				const arr = listeners.get(type) ?? [];
				const idx = arr.indexOf(cb);
				if (idx !== -1) arr.splice(idx, 1);
			};
		});
		const send = vi.fn((msg: unknown) => {
			sentMessages.push(msg);
			// Immediately fire SPAWN_OK so the promise resolves
			const cbs = listeners.get("SPAWN_OK") ?? [];
			for (const cb of cbs) cb({ type: "SPAWN_OK", channelId: "ch-new" });
		});
		return { on, send };
	}

	beforeEach(() => {
		localStorageMap.set("lasterm_token", "test-token");
	});

	it("sends SPAWN without groupId when autoGroup is none", async () => {
		mockFetch.mockImplementation((url: string) => {
			const body = url.includes("/api/groups") ? [makeGroupRowWithOrder("g1", "Alpha", 0)] : [];
			return Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
		});

		const sentMessages: unknown[] = [];
		const store = useChannelsStore();
		await store.fetchChannels("host-1");

		const sessionStore = useSessionStore();
		const { on, send } = setupWsClient(sentMessages);
		// @ts-expect-error — overwrite reactive wsClient for test
		sessionStore.wsClient = { on, send };

		// configStore defaults autoGroup to undefined (falsy) — no assignment
		await store.spawnChannel("host-1");

		expect(send).toHaveBeenCalledOnce();
		const msg = sentMessages[0] as Record<string, unknown>;
		expect(msg.type).toBe("SPAWN");
		expect(msg.groupId).toBeUndefined();
	});

	it("sends SPAWN with first group's id when autoGroup is first", async () => {
		mockFetch.mockImplementation((url: string) => {
			const body = url.includes("/api/groups")
				? [makeGroupRowWithOrder("g2", "Beta", 10), makeGroupRowWithOrder("g1", "Alpha", 0)]
				: [];
			return Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
		});

		const sentMessages: unknown[] = [];
		const store = useChannelsStore();
		await store.fetchChannels("host-1");

		const sessionStore = useSessionStore();
		const { on, send } = setupWsClient(sentMessages);
		// @ts-expect-error — overwrite reactive wsClient for test
		sessionStore.wsClient = { on, send };

		const configStore = useConfigStore();
		configStore.uiConfig = { ...configStore.uiConfig, channels: { autoGroup: "first" } };

		await store.spawnChannel("host-1");

		expect(send).toHaveBeenCalledOnce();
		const msg = sentMessages[0] as Record<string, unknown>;
		expect(msg.type).toBe("SPAWN");
		// g1 has sortOrder 0 — it's first
		expect(msg.groupId).toBe("g1");
	});

	it("sends SPAWN without groupId when autoGroup is first but no groups exist", async () => {
		mockFetch.mockImplementation((url: string) => {
			const body = url.includes("/api/groups") ? [] : [];
			return Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
		});

		const sentMessages: unknown[] = [];
		const store = useChannelsStore();
		await store.fetchChannels("host-1");

		const sessionStore = useSessionStore();
		const { on, send } = setupWsClient(sentMessages);
		// @ts-expect-error — overwrite reactive wsClient for test
		sessionStore.wsClient = { on, send };

		const configStore = useConfigStore();
		configStore.uiConfig = { ...configStore.uiConfig, channels: { autoGroup: "first" } };

		await store.spawnChannel("host-1");

		expect(send).toHaveBeenCalledOnce();
		const msg = sentMessages[0] as Record<string, unknown>;
		expect(msg.type).toBe("SPAWN");
		expect(msg.groupId).toBeUndefined();
	});

	// An empty pane opens terminals on any host (#625): the pane over one on a
	// host not in view reads its host, for its profile and theme, before any
	// listing has named it.
	it("knows a spawned terminal's host as soon as SPAWN_OK answers", async () => {
		mockFetch.mockImplementation(() =>
			Promise.resolve({ ok: true, json: () => Promise.resolve([]) }),
		);
		const store = useChannelsStore();
		await store.fetchChannels("host-1");

		const sessionStore = useSessionStore();
		const { on, send } = setupWsClient([]);
		// @ts-expect-error — overwrite reactive wsClient for test
		sessionStore.wsClient = { on, send };

		const channelId = await store.spawnChannel("host-2", { select: false });

		expect(channelId).toBe("ch-new");
		expect(store.channelHostMap.get("ch-new")).toBe("host-2");
		expect(store.activeHostId).toBe("host-1");
	});
});

describe("useChannelsStore — spawnChannel agent sync handling", () => {
	function setupManualWsClient(sentMessages: unknown[]): {
		emit: (type: string, msg: unknown) => void;
		on: ReturnType<typeof vi.fn>;
		send: ReturnType<typeof vi.fn>;
	} {
		const listeners = new Map<string, ((msg: unknown) => void)[]>();
		const on = vi.fn((type: string, cb: (msg: unknown) => void) => {
			if (!listeners.has(type)) listeners.set(type, []);
			listeners.get(type)?.push(cb);
			return () => {
				const arr = listeners.get(type) ?? [];
				const idx = arr.indexOf(cb);
				if (idx !== -1) arr.splice(idx, 1);
			};
		});
		const send = vi.fn((msg: unknown) => {
			sentMessages.push(msg);
		});
		const emit = (type: string, msg: unknown) => {
			for (const cb of listeners.get(type) ?? []) {
				cb(msg);
			}
		};
		return { emit, on, send };
	}

	beforeEach(() => {
		localStorageMap.set("lasterm_token", "test-token");
		mockFetch.mockResolvedValue({ ok: true, json: () => Promise.resolve([]) });
	});

	it("does not reject a pending spawn when AGENT_SYNCED arrives before SPAWN_OK", async () => {
		const sentMessages: unknown[] = [];
		const store = useChannelsStore();
		const sessionStore = useSessionStore();
		const { emit, on, send } = setupManualWsClient(sentMessages);
		// @ts-expect-error — overwrite reactive wsClient for test
		sessionStore.wsClient = { on, send };

		const spawn = store.spawnChannel("host-1");

		emit("AGENT_SYNCED", {
			type: "AGENT_SYNCED",
			hostId: "host-1",
			hostname: "prod-box",
			message: "Agent on prod-box updated to the current version",
		});
		emit("SPAWN_OK", { type: "SPAWN_OK", channelId: "ch-new" });

		await expect(spawn).resolves.toBe("ch-new");
		expect(send).toHaveBeenCalledOnce();
	});
});

// ---------------------------------------------------------------------------
// spawnChannel — the clock while a prompt is on screen
// ---------------------------------------------------------------------------

describe("useChannelsStore — spawnChannel waiting on a person", () => {
	/** A hub that answers nothing until this test says so. */
	function silentWsClient(): {
		on: ReturnType<typeof vi.fn>;
		send: ReturnType<typeof vi.fn>;
		emit: (msg: Record<string, unknown>) => void;
	} {
		const listeners = new Map<string, ((msg: unknown) => void)[]>();
		const on = vi.fn((type: string, cb: (msg: unknown) => void) => {
			if (!listeners.has(type)) listeners.set(type, []);
			listeners.get(type)?.push(cb);
			return () => {
				const arr = listeners.get(type) ?? [];
				const idx = arr.indexOf(cb);
				if (idx !== -1) arr.splice(idx, 1);
			};
		});
		const send = vi.fn();
		const emit = (msg: Record<string, unknown>): void => {
			for (const cb of listeners.get(msg.type as string) ?? []) cb(msg);
		};
		return { on, send, emit };
	}

	// Ten seconds is the hub's own budget; it is not a budget for comparing a
	// fingerprint against another source. A spawn that fails under the prompt it
	// caused reports a timeout for something nobody was late for (#437).
	it("stops counting the ten seconds once a prompt for this host arrives", async () => {
		vi.useFakeTimers();
		try {
			const sessionStore = useSessionStore();
			const ws = silentWsClient();
			// @ts-expect-error — overwrite reactive wsClient for test
			sessionStore.wsClient = { on: ws.on, send: ws.send };
			const store = useChannelsStore();

			const spawn = store.spawnChannel("host-1", { select: false });
			const settled = vi.fn();
			void spawn.then(settled, settled);

			ws.emit({ type: "HOST_VERIFY", hostId: "host-1", promptId: "p1" });
			await vi.advanceTimersByTimeAsync(30_000);
			expect(settled).not.toHaveBeenCalled();

			ws.emit({ type: "SPAWN_OK", channelId: "ch-new" });
			await expect(spawn).resolves.toBe("ch-new");
		} finally {
			vi.useRealTimers();
		}
	});

	it("still gives up when nothing answers at all", async () => {
		vi.useFakeTimers();
		try {
			const sessionStore = useSessionStore();
			const ws = silentWsClient();
			// @ts-expect-error — overwrite reactive wsClient for test
			sessionStore.wsClient = { on: ws.on, send: ws.send };
			const store = useChannelsStore();

			const spawn = store.spawnChannel("host-1", { select: false });
			const rejected = vi.fn();
			void spawn.catch(rejected);

			await vi.advanceTimersByTimeAsync(15_001);

			// The pane shows this message: it names the deadline that fired (#1033).
			expect(rejected).toHaveBeenCalledWith(
				expect.objectContaining({ message: "SPAWN timeout — no SPAWN_OK after 15s" }),
			);
		} finally {
			vi.useRealTimers();
		}
	});

	// The hub says it is connecting the host: each wait of that connection has
	// its own bound, up to 120 s on a slow host, so the pane waits for the
	// hub's answer, and gives up at once if the socket it would come on closes
	// (#1034).
	describe("while the hub connects the host (#1034)", () => {
		const MINUTE = 60_000;

		function spawning() {
			const sessionStore = useSessionStore();
			const ws = silentWsClient();
			const disconnectListeners: Array<() => void> = [];
			const onDisconnect = vi.fn((cb: () => void) => {
				disconnectListeners.push(cb);
				return () => {
					const idx = disconnectListeners.indexOf(cb);
					if (idx !== -1) disconnectListeners.splice(idx, 1);
				};
			});
			// @ts-expect-error — overwrite reactive wsClient for test
			sessionStore.wsClient = { on: ws.on, send: ws.send, onDisconnect };
			const store = useChannelsStore();
			const spawn = store.spawnChannel("host-1", { select: false });
			const sent = ws.send.mock.calls[0] as [{ requestId: string }];
			const requestId = sent[0].requestId;
			const outcome = { settled: false, error: undefined as Error | undefined };
			void spawn.then(
				() => {
					outcome.settled = true;
				},
				(err: Error) => {
					outcome.settled = true;
					outcome.error = err;
				},
			);
			const disconnect = (): void => {
				for (const cb of [...disconnectListeners]) cb();
			};
			return { ws, spawn, requestId, outcome, disconnect };
		}

		it("waits for the hub while it connects the host (#1034)", async () => {
			vi.useFakeTimers();
			try {
				const held = spawning();
				held.ws.emit({ type: "HOST_CONNECTING", hostId: "host-1", requestId: held.requestId });
				await vi.advanceTimersByTimeAsync(29 * MINUTE);
				expect(held.outcome.settled).toBe(false);
				held.ws.emit({ type: "SPAWN_OK", channelId: "ch-slow", requestId: held.requestId });
				await expect(held.spawn).resolves.toBe("ch-slow");

				const unanswered = spawning();
				unanswered.ws.emit({
					type: "HOST_CONNECTING",
					hostId: "host-1",
					requestId: unanswered.requestId,
				});
				await vi.advanceTimersByTimeAsync(29 * MINUTE);
				expect(unanswered.outcome.settled).toBe(false);
				await vi.advanceTimersByTimeAsync(MINUTE + 1);
				expect(unanswered.outcome.error?.message).toBe(
					"The hub stopped answering while it connected the host.",
				);
			} finally {
				vi.useRealTimers();
			}
		});

		it("does not wait for another spawn's connection (#1034)", async () => {
			vi.useFakeTimers();
			try {
				const otherHost = spawning();
				otherHost.ws.emit({
					type: "HOST_CONNECTING",
					hostId: "host-2",
					requestId: otherHost.requestId,
				});
				const otherSpawn = spawning();
				otherSpawn.ws.emit({ type: "HOST_CONNECTING", hostId: "host-1", requestId: "not-mine" });
				await vi.advanceTimersByTimeAsync(15_001);
				expect(otherHost.outcome.error?.message).toBe("SPAWN timeout — no SPAWN_OK after 15s");
				expect(otherSpawn.outcome.error?.message).toBe("SPAWN timeout — no SPAWN_OK after 15s");
			} finally {
				vi.useRealTimers();
			}
		});

		it("lets a late prompt extend the connecting hold (#1034)", async () => {
			vi.useFakeTimers();
			try {
				const held = spawning();
				held.ws.emit({ type: "HOST_CONNECTING", hostId: "host-1", requestId: held.requestId });
				await vi.advanceTimersByTimeAsync(28 * MINUTE);
				held.ws.emit({ type: "AUTH_PROMPT", hostId: "host-1", promptType: "password" });
				await vi.advanceTimersByTimeAsync(4 * MINUTE);
				expect(held.outcome.settled).toBe(false);
				await vi.advanceTimersByTimeAsync(MINUTE + 1);
				expect(held.outcome.error?.message).toBe(
					"The hub stopped answering while a prompt was open.",
				);
			} finally {
				vi.useRealTimers();
			}
		});

		it("lets a jump's prompt extend its target's connecting hold (#1034)", async () => {
			vi.useFakeTimers();
			try {
				const held = spawning();
				held.ws.emit({ type: "HOST_CONNECTING", hostId: "host-1", requestId: held.requestId });
				await vi.advanceTimersByTimeAsync(28 * MINUTE);
				held.ws.emit({ type: "AUTH_PROMPT", hostId: "host-2", promptType: "password" });
				await vi.advanceTimersByTimeAsync(4 * MINUTE);
				expect(held.outcome.settled).toBe(false);
			} finally {
				vi.useRealTimers();
			}
		});

		it("keeps the later deadline of two holds (#1034)", async () => {
			vi.useFakeTimers();
			try {
				const held = spawning();
				held.ws.emit({ type: "HOST_CONNECTING", hostId: "host-1", requestId: held.requestId });
				await vi.advanceTimersByTimeAsync(MINUTE);
				held.ws.emit({ type: "HOST_VERIFY", hostId: "host-1", promptId: "p1" });
				await vi.advanceTimersByTimeAsync(28 * MINUTE);
				expect(held.outcome.settled).toBe(false);
				await vi.advanceTimersByTimeAsync(MINUTE + 1);
				expect(held.outcome.error?.message).toBe(
					"The hub stopped answering while it connected the host.",
				);
			} finally {
				vi.useRealTimers();
			}
		});

		it("gives up a held spawn when the socket to the hub closes (#1034)", async () => {
			vi.useFakeTimers();
			try {
				const held = spawning();
				held.ws.emit({ type: "HOST_CONNECTING", hostId: "host-1", requestId: held.requestId });
				held.disconnect();
				await vi.advanceTimersByTimeAsync(0);
				expect(held.outcome.error?.message).toBe(
					"The connection to the hub was lost while it connected the host.",
				);

				const notHeld = spawning();
				notHeld.disconnect();
				await vi.advanceTimersByTimeAsync(14_000);
				expect(notHeld.outcome.settled).toBe(false);
				await vi.advanceTimersByTimeAsync(1_001);
				expect(notHeld.outcome.error?.message).toBe("SPAWN timeout — no SPAWN_OK after 15s");
			} finally {
				vi.useRealTimers();
			}
		});
	});

	// The hub gives its agent ten seconds, then says why it heard nothing: that
	// the host went away meanwhile, which a pane waits out (#605). A client
	// that gave up at ten seconds too never heard it.
	it("waits past the hub's own ten seconds for its answer", async () => {
		vi.useFakeTimers();
		try {
			const sessionStore = useSessionStore();
			const ws = silentWsClient();
			// @ts-expect-error — overwrite reactive wsClient for test
			sessionStore.wsClient = { on: ws.on, send: ws.send };
			const store = useChannelsStore();

			const spawn = store.spawnChannel("host-pi", { select: false, reuseChannelId: "pi-shell" });
			const settled = vi.fn();
			void spawn.then(settled, settled);

			await vi.advanceTimersByTimeAsync(10_500);
			expect(settled).not.toHaveBeenCalled();

			ws.emit({
				type: "ERROR",
				code: "HOST_UNREACHABLE",
				message: "raspberrypi cannot be reached right now.",
				hostId: "host-pi",
				hostStatus: "disconnected",
				channelId: "pi-shell",
			});
			await expect(spawn).rejects.toMatchObject({ code: "HOST_UNREACHABLE", hostId: "host-pi" });
		} finally {
			vi.useRealTimers();
		}
	});

	// A cancel says which secret was not given, so the pane can say it (#875).
	it.each(["passphrase", "password"] as const)(
		"says the %s its host asked for was not given",
		async (promptType) => {
			const sessionStore = useSessionStore();
			const ws = silentWsClient();
			// @ts-expect-error — overwrite reactive wsClient for test
			sessionStore.wsClient = { on: ws.on, send: ws.send };
			const store = useChannelsStore();

			const spawn = store.spawnChannel("host-pi", { select: false });
			// Another host's question is not this spawn's.
			const other = promptType === "password" ? "passphrase" : "password";
			ws.emit({ type: "AUTH_PROMPT", hostId: "host-other", promptType: other, promptId: "p0" });
			ws.emit({ type: "AUTH_PROMPT", hostId: "host-pi", promptType, promptId: "p1" });
			ws.emit({
				type: "ERROR",
				code: ErrorCode.AUTH_CANCELLED,
				message: "Authentication cancelled by user",
			});

			await expect(spawn).rejects.toMatchObject({
				code: ErrorCode.AUTH_CANCELLED,
				asked: promptType,
			});
		},
	);
});

// ---------------------------------------------------------------------------
// handleChannelCreated — multi-client sync (CHANNEL_CREATED WS message)
// ---------------------------------------------------------------------------

function makeCreatedMsg(overrides?: Partial<ChannelCreatedMessage>): ChannelCreatedMessage {
	return {
		type: "CHANNEL_CREATED",
		hostId: "host-1",
		channelId: "ch-new",
		sessionId: "sess-1",
		shell: "/bin/bash",
		cols: 80,
		rows: 24,
		status: "live",
		displayTitle: "Terminal",
		createdAt: "2026-01-01T00:00:00Z",
		updatedAt: "2026-01-01T00:00:00Z",
		...overrides,
	};
}

function stubEmpty(): void {
	mockFetch.mockImplementation(() =>
		Promise.resolve({ ok: true, json: () => Promise.resolve([]) }),
	);
}

describe("useChannelsStore — handleChannelCreated", () => {
	it("adds the new channel to the list when the host matches", async () => {
		stubEmpty();
		const store = useChannelsStore();
		// Load host-1 (channels will be empty — REST returns [])
		await store.fetchChannels("host-1");
		expect(store.channels).toHaveLength(0);

		store.handleChannelCreated(makeCreatedMsg());

		expect(store.channels).toHaveLength(1);
		expect(store.channels[0]?.id).toBe("ch-new");
		expect(store.channels[0]?.status).toBe("live");
	});

	// A dead terminal brought back keeps its id, so the message about it arrives
	// for a channel the client already has. Skipping it left the terminal greyed
	// out in the sidebar with its shell running behind it, and a second Restart
	// then opened a stranger beside it.
	it("takes the hub's word for a terminal that has come back", async () => {
		mockFetch.mockImplementation((url: string) =>
			Promise.resolve({
				ok: true,
				json: () =>
					Promise.resolve(
						url.includes("/api/channels")
							? [
									{
										id: "ch-new",
										session_id: "sess-old",
										shell: "/bin/bash",
										cols: 80,
										rows: 24,
										status: "dead",
										created_at: "2026-01-01T00:00:00Z",
										updated_at: "2026-01-01T00:00:00Z",
									},
								]
							: [],
					),
			}),
		);
		const store = useChannelsStore();
		await store.fetchChannels("host-1");
		expect(store.channels[0]?.status).toBe("dead");

		store.handleChannelCreated(
			makeCreatedMsg({ sessionId: "sess-new", status: "live", cols: 120, rows: 40 }),
		);

		expect(store.channels).toHaveLength(1);
		expect(store.channels[0]?.status).toBe("live");
		expect(store.channels[0]?.sessionId).toBe("sess-new");
		expect(store.channels[0]?.cols).toBe(120);
	});

	it("channel becomes visible with status live — no pendingStatuses gap", async () => {
		// This proves the grey-icon race is gone: the channel enters the list
		// already-live so updateChannelStatus never needs to buffer it.
		// Also asserts pendingStatuses is purged after handleChannelCreated so a
		// stale buffered entry cannot resurrect a later dead channel (M1 guard).
		stubEmpty();
		const store = useChannelsStore();
		await store.fetchChannels("host-1");

		// Simulate CHANNEL_STATE("live") arriving before the channel was loaded —
		// this buffers an entry in pendingStatuses.
		store.updateChannelStatus("ch-new", "live");

		// Now the channel materialises via CHANNEL_CREATED.
		store.handleChannelCreated(makeCreatedMsg());

		const ch = store.channels.find((c) => c.id === "ch-new");
		expect(ch).toBeDefined();
		expect(ch?.status).toBe("live");

		// The channel then dies on the server.  fetchChannels (same host, so
		// hostChanged===false → pendingStatuses NOT cleared automatically) returns
		// it as "dead".  The stale "live" buffer must NOT overwrite server-truth.
		mockFetch.mockImplementation((url: string) => {
			const body = url.includes("/api/groups")
				? []
				: [
						{
							id: "ch-new",
							session_id: "sess-1",
							shell: "/bin/bash",
							cols: 80,
							rows: 24,
							status: "dead",
							created_at: "2026-01-01T00:00:00Z",
							updated_at: "2026-01-01T00:00:00Z",
						},
					];
			return Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
		});
		await store.fetchChannels("host-1");

		const chAfter = store.channels.find((c) => c.id === "ch-new");
		expect(chAfter?.status).toBe("dead");
	});

	it("is host-scoped: ignores CHANNEL_CREATED for a host the client is not viewing", async () => {
		stubEmpty();
		const store = useChannelsStore();
		// Client is viewing host-1
		await store.fetchChannels("host-1");

		// Message is for host-2 — must be ignored
		store.handleChannelCreated(makeCreatedMsg({ hostId: "host-2" }));

		expect(store.channels).toHaveLength(0);
	});

	it("deduplicates: no-op if the channel is already present (spawning client race)", async () => {
		mockFetch.mockImplementation((url: string) => {
			const body = url.includes("/api/groups")
				? []
				: [
						{
							id: "ch-new",
							session_id: "sess-1",
							shell: "/bin/bash",
							cols: 80,
							rows: 24,
							status: "live",
							created_at: "2026-01-01T00:00:00Z",
							updated_at: "2026-01-01T00:00:00Z",
						},
					];
			return Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
		});

		const store = useChannelsStore();
		// fetchChannels already populated ch-new (spawning client path)
		await store.fetchChannels("host-1");
		expect(store.channels).toHaveLength(1);

		// CHANNEL_CREATED arrives (broadcast catches up) — must NOT duplicate
		store.handleChannelCreated(makeCreatedMsg());

		expect(store.channels).toHaveLength(1);
	});

	it("tracks channelId → hostId in channelHostMap", async () => {
		stubEmpty();
		const store = useChannelsStore();
		await store.fetchChannels("host-1");

		store.handleChannelCreated(makeCreatedMsg());

		expect(store.channelHostMap.get("ch-new")).toBe("host-1");
	});

	it("forwards optional fields (args, cwd) when present", async () => {
		stubEmpty();
		const store = useChannelsStore();
		await store.fetchChannels("host-1");

		store.handleChannelCreated(
			makeCreatedMsg({ args: ["-l"], cwd: "/home/user", channelId: "ch-args" }),
		);

		const ch = store.channels.find((c) => c.id === "ch-args");
		expect(ch?.args).toEqual(["-l"]);
		expect(ch?.cwd).toBe("/home/user");
	});
});

// ---------------------------------------------------------------------------
// M1 full race: CHANNEL_STATE buffered → CHANNEL_CREATED → dead → fetchChannels
// ---------------------------------------------------------------------------

describe("useChannelsStore — M1: stale pendingStatuses cannot resurrect a dead channel", () => {
	function makeChannelRow(
		id: string,
		status: "live" | "dead" | "connecting" = "live",
	): Record<string, unknown> {
		return {
			id,
			session_id: "sess-1",
			shell: "/bin/bash",
			cols: 80,
			rows: 24,
			status,
			created_at: "2026-01-01T00:00:00Z",
			updated_at: "2026-01-01T00:00:00Z",
		};
	}

	it(
		"CHANNEL_STATE(live) buffered before CHANNEL_CREATED — after channel dies, " +
			"same-host fetchChannels returns dead — channel must stay dead (purge mutation catch)",
		async () => {
			// Step 1: channels empty, CHANNEL_STATE("live") arrives → buffered in pendingStatuses.
			mockFetch.mockImplementation((url: string) => {
				const body = url.includes("/api/groups") ? [] : [];
				return Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
			});
			const store = useChannelsStore();
			await store.fetchChannels("host-1");
			// Buffer a "live" status before the channel exists.
			store.updateChannelStatus("ch-m1", "live");

			// Step 2: CHANNEL_CREATED arrives — channel materialises.
			store.handleChannelCreated(makeCreatedMsg({ channelId: "ch-m1", status: "live" }));
			expect(store.channels.find((c) => c.id === "ch-m1")?.status).toBe("live");

			// Step 3: server reports channel as dead.
			// Same host (host-1) → hostChanged===false → pendingStatuses NOT cleared automatically.
			// The handleChannelCreated purge MUST have removed the "live" entry so that
			// fetchChannels now surfaces server-truth ("dead") without overwrite.
			mockFetch.mockImplementation((url: string) => {
				const body = url.includes("/api/groups") ? [] : [makeChannelRow("ch-m1", "dead")];
				return Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
			});
			await store.fetchChannels("host-1");

			const ch = store.channels.find((c) => c.id === "ch-m1");
			expect(ch?.status).toBe("dead");
			// Verify by running a second same-host fetch (still returns dead) — if
			// the buffered entry had survived the purge, it would flip status to "live".
			await store.fetchChannels("host-1");
			expect(store.channels.find((c) => c.id === "ch-m1")?.status).toBe("dead");
		},
	);
});

// ---------------------------------------------------------------------------
// F1: stale group-fetch race — generation guard must cover groups.value
// ---------------------------------------------------------------------------

describe("useChannelsStore — F1: stale fetchChannels must not overwrite newer generation groups", () => {
	function _stubControlledFetch(opts: {
		groupsForFirst: Record<string, unknown>[];
		groupsForSecond: Record<string, unknown>[];
	}): {
		resolveFirstChannels: () => void;
		resolveSecondChannels: () => void;
	} {
		let resolveFirstChannels!: () => void;
		let resolveSecondChannels!: () => void;
		let callCount = 0;

		const firstChannelsDone = new Promise<void>((r) => {
			resolveFirstChannels = r;
		});
		const secondChannelsDone = new Promise<void>((r) => {
			resolveSecondChannels = r;
		});

		mockFetch.mockImplementation(async (url: string) => {
			const isGroups = (url as string).includes("/api/groups");
			if (isGroups) {
				// First call returns first groups, second call returns second groups.
				callCount++;
				const groups = callCount === 1 ? opts.groupsForFirst : opts.groupsForSecond;
				return { ok: true, json: () => Promise.resolve(groups) };
			}
			// Channels: first fetch is held, second resolves immediately.
			if (callCount <= 1) {
				// First channels fetch — held until released
				await firstChannelsDone;
			} else {
				await secondChannelsDone;
			}
			return { ok: true, json: () => Promise.resolve([]) };
		});

		return { resolveFirstChannels, resolveSecondChannels };
	}

	it("stale (older-generation) fetch resolving last must NOT overwrite newer generation groups", async () => {
		// Arrange two fetch invocations:
		//   - fetch-1 (gen=1): slow, carries "OldGroup" groups
		//   - fetch-2 (gen=2): fast, carries "NewGroup" groups; resolves first
		//
		// Mutation caught: committing groups.value inside _fetchGroupsRaw (before
		// the generation guard) would let fetch-1's stale groups clobber fetch-2's.

		let resolveFirst!: () => void;
		let resolveSecond!: () => void;

		const firstChannelsDone = new Promise<void>((r) => {
			resolveFirst = r;
		});
		const secondChannelsDone = new Promise<void>((r) => {
			resolveSecond = r;
		});

		const groupsForGen1 = [makeGroupRow("g-stale", "OldGroup")];
		const groupsForGen2 = [makeGroupRow("g-fresh", "NewGroup")];

		// Track which generation the groups fetch belongs to via call order.
		let groupsFetchCount = 0;
		let channelsFetchCount = 0;

		mockFetch.mockImplementation(async (url: string) => {
			const isGroups = (url as string).includes("/api/groups");
			if (isGroups) {
				groupsFetchCount++;
				const thisGen = groupsFetchCount;
				const groups = thisGen === 1 ? groupsForGen1 : groupsForGen2;
				return { ok: true, json: () => Promise.resolve(groups) };
			}
			// Channels fetches: gen-1 is HELD, gen-2 resolves immediately then gen-1 resolves late.
			channelsFetchCount++;
			const thisCall = channelsFetchCount;
			if (thisCall === 1) {
				// gen-1 channels — hold until told to release
				await firstChannelsDone;
			} else {
				// gen-2 channels — resolve immediately then release gen-1 after
				await secondChannelsDone;
			}
			return { ok: true, json: () => Promise.resolve([]) };
		});

		const store = useChannelsStore();

		// Start fetch-1 (gen=1) — it will hang waiting for channels.
		const fetch1Promise = store.fetchChannels("host-1");

		// Start fetch-2 (gen=2) immediately — groups resolve fast, channels resolve fast.
		// fetch-2 must win and set groups to NewGroup.
		const fetch2Promise = store.fetchChannels("host-1");

		// Let gen-2 complete first.
		resolveSecond();
		await fetch2Promise;

		// At this point the store should reflect gen-2 groups.
		expect(store.groups.map((g) => g.id)).toContain("g-fresh");
		expect(store.groups.map((g) => g.id)).not.toContain("g-stale");

		// Now release gen-1's channel fetch — it resolves LATE with OldGroup groups.
		// The generation guard MUST discard it; groups.value must remain "NewGroup".
		resolveFirst();
		await fetch1Promise;

		expect(store.groups.map((g) => g.id)).not.toContain("g-stale");
		expect(store.groups.map((g) => g.id)).toContain("g-fresh");
	});
});

// ---------------------------------------------------------------------------
// M2 race: CHANNEL_CREATED during in-flight fetchChannels
// ---------------------------------------------------------------------------

describe("useChannelsStore — M2: WS-added channel preserved when fetchChannels resolves", () => {
	it(
		"channel added by handleChannelCreated while fetchChannels is in-flight — " +
			"resolve with data lacking that channel — WS-added channel must still be present " +
			"(mutation catch: blindly setting channels.value=data on resolve)",
		async () => {
			// Controlled promise to pause the REST response mid-flight.
			let resolveChannels!: (v: unknown) => void;
			const channelsPromise = new Promise((r) => {
				resolveChannels = r;
			});

			mockFetch.mockImplementation((url: string) => {
				if (url.includes("/api/groups")) {
					return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
				}
				// Channels response is held — snapshot was taken BEFORE ch-ws existed.
				return channelsPromise.then(() => ({
					ok: true,
					json: () => Promise.resolve([]),
				}));
			});

			const store = useChannelsStore();
			const fetchPromise = store.fetchChannels("host-1");

			// CHANNEL_CREATED arrives while the REST request is still in-flight.
			store.handleChannelCreated(makeCreatedMsg({ channelId: "ch-ws", status: "live" }));

			// Verify it was added to channels immediately.
			expect(store.channels.find((c) => c.id === "ch-ws")).toBeDefined();

			// Now resolve the fetch with a server snapshot that LACKS ch-ws
			// (it was created AFTER the REST snapshot was taken).
			resolveChannels(undefined);
			await fetchPromise;

			// ch-ws must still be present — the WS event is the authority for
			// channels created after the REST snapshot.
			expect(store.channels.find((c) => c.id === "ch-ws")).toBeDefined();
			expect(store.channels.find((c) => c.id === "ch-ws")?.status).toBe("live");
		},
	);
});

// ---------------------------------------------------------------------------
// G1 holistic-guard: post-JSON race — stale fetch resolving after json() parse
// ---------------------------------------------------------------------------

describe("useChannelsStore — G1: stale fetch resolving after channelsRes.json() must not commit", () => {
	it(
		"post-JSON race: gen-N json() resolves after gen-N+1 committed " +
			"— channels.value must reflect gen-N+1, NOT gen-N " +
			"(mutation caught: committing channels.value before the single post-await guard)",
		async () => {
			// Controlled teardown: gen-1 (host-A) is held until after gen-2 (host-B) commits.
			// After gen-2 commits, gen-1's json() resolves — the guard must discard it.
			let resolveHostAJson!: () => void;
			const hostAJsonReady = new Promise<void>((r) => {
				resolveHostAJson = r;
			});

			function makeRow(id: string): Record<string, unknown> {
				return {
					id,
					session_id: "sess-1",
					shell: "/bin/bash",
					cols: 80,
					rows: 24,
					status: "live",
					created_at: "2026-01-01T00:00:00Z",
					updated_at: "2026-01-01T00:00:00Z",
				};
			}

			// Track which channels call this is (1=host-A fetch, 2=host-B fetch).
			let channelsFetchCount = 0;

			mockFetch.mockImplementation((url: string) => {
				if ((url as string).includes("/api/groups")) {
					return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
				}
				channelsFetchCount++;
				const call = channelsFetchCount;
				if (call === 1) {
					// host-A fetch: Response resolves immediately but json() is held.
					return Promise.resolve({
						ok: true,
						json: () => hostAJsonReady.then(() => [makeRow("ch-host-a")]),
					});
				}
				// host-B fetch: resolves fully immediately.
				return Promise.resolve({
					ok: true,
					json: () => Promise.resolve([makeRow("ch-host-b")]),
				});
			});

			const store = useChannelsStore();

			// Start gen-1 (host-A) — its json() is held.
			const fetchA = store.fetchChannels("host-a");

			// Start gen-2 (host-B) — it will fully resolve (new host, channels cleared).
			await store.fetchChannels("host-b");

			// Gen-2 has committed — channels.value must be host-B's list.
			expect(store.channels.map((c) => c.id)).toContain("ch-host-b");
			expect(store.channels.map((c) => c.id)).not.toContain("ch-host-a");

			// Now unblock gen-1's json() — the single post-await guard must discard it.
			resolveHostAJson();
			await fetchA;

			// channels.value must still reflect gen-2 (host-B), NOT overwritten by gen-1.
			expect(store.channels.map((c) => c.id)).toContain("ch-host-b");
			expect(store.channels.map((c) => c.id)).not.toContain("ch-host-a");
		},
	);
});

// ---------------------------------------------------------------------------
// G2 holistic-guard: error-clobber race — stale failed fetch must not clear
//                    a newer generation's (null) error state
// ---------------------------------------------------------------------------

describe("useChannelsStore — G2: stale failed fetch must not clobber newer generation error=null", () => {
	it(
		"error clobber: gen-N+1 succeeds (error stays null); gen-N fails afterward " +
			"— error.value must remain null " +
			"(mutation caught: assigning error.value in catch without generation guard)",
		async () => {
			// gen-1 starts first; its json() is held so it resolves AFTER gen-2.
			// gen-2 starts second; it fails immediately (network error).
			// gen-3 starts third; it succeeds and clears error.
			// Then gen-1's failure resolves — the guarded catch must NOT re-set error.

			// Simpler scenario that directly tests the catch guard:
			// gen-1: response ok but json() is held → will fail with a thrown error later
			// gen-2: succeeds fully → error.value = null

			let _resolveGen1Json!: (v: unknown) => void;
			let rejectGen1Json!: (reason: unknown) => void;
			const gen1JsonPromise = new Promise<unknown>((res, rej) => {
				_resolveGen1Json = res;
				rejectGen1Json = rej;
			});

			function makeRow(id: string): Record<string, unknown> {
				return {
					id,
					session_id: "sess-1",
					shell: "/bin/bash",
					cols: 80,
					rows: 24,
					status: "live",
					created_at: "2026-01-01T00:00:00Z",
					updated_at: "2026-01-01T00:00:00Z",
				};
			}

			let channelsFetchCount = 0;
			mockFetch.mockImplementation((url: string) => {
				if ((url as string).includes("/api/groups")) {
					return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
				}
				channelsFetchCount++;
				const call = channelsFetchCount;
				if (call === 1) {
					// gen-1 Response is fine but json() is controlled (will be rejected).
					return Promise.resolve({
						ok: true,
						json: () => gen1JsonPromise,
					});
				}
				// gen-2+: immediately succeeds with a channel.
				return Promise.resolve({
					ok: true,
					json: () => Promise.resolve([makeRow("ch-gen2")]),
				});
			});

			const store = useChannelsStore();

			// Start gen-1 — its json() is held.
			const fetchGen1 = store.fetchChannels("host-1");

			// Start gen-2 (same host) — it fully succeeds.
			await store.fetchChannels("host-1");

			// Gen-2 succeeded → error must be null.
			expect(store.error).toBeNull();
			expect(store.channels.map((c) => c.id)).toContain("ch-gen2");

			// Now make gen-1's json() throw — it's a stale fetch.
			// The guarded catch must NOT assign error.value for the stale generation.
			rejectGen1Json(new Error("stale-network-failure"));
			await fetchGen1;

			// error.value must still be null — gen-2 succeeded, gen-1's failure is stale.
			expect(store.error).toBeNull();
		},
	);
});

// ---------------------------------------------------------------------------
// G3 holistic-guard: loading lifecycle — stale fetch must not flip loading
// ---------------------------------------------------------------------------

describe("useChannelsStore — G3: stale fetch finally must not flip loading for current generation", () => {
	it(
		"loading lifecycle: stale gen-N finishing after gen-N+1 must not set loading=false " +
			"for the current generation if it is still in-flight " +
			"(mutation caught: unconditional loading.value=false in finally)",
		async () => {
			// gen-1: slow json() — resolves after gen-2 is in-flight.
			// gen-2: slow json() too — we observe loading stays true while gen-2 is pending.

			let resolveGen1Json!: () => void;
			let resolveGen2Json!: () => void;

			const gen1JsonReady = new Promise<void>((r) => {
				resolveGen1Json = r;
			});
			const gen2JsonReady = new Promise<void>((r) => {
				resolveGen2Json = r;
			});

			let channelsFetchCount = 0;
			mockFetch.mockImplementation((url: string) => {
				if ((url as string).includes("/api/groups")) {
					return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
				}
				channelsFetchCount++;
				const call = channelsFetchCount;
				if (call === 1) {
					return Promise.resolve({ ok: true, json: () => gen1JsonReady.then(() => []) });
				}
				return Promise.resolve({ ok: true, json: () => gen2JsonReady.then(() => []) });
			});

			const store = useChannelsStore();

			// Start gen-1 — it will be superseded.
			const fetchGen1 = store.fetchChannels("host-1");
			expect(store.loading).toBe(true);

			// Start gen-2 — supersedes gen-1.
			const fetchGen2 = store.fetchChannels("host-1");
			expect(store.loading).toBe(true);

			// Release gen-1 first — its finally must NOT flip loading=false because
			// gen-2 is still in-flight and gen-2 is the current generation.
			resolveGen1Json();
			await fetchGen1;

			// gen-2 is still pending — loading must still be true.
			expect(store.loading).toBe(true);

			// Now finish gen-2 — loading can become false.
			resolveGen2Json();
			await fetchGen2;

			expect(store.loading).toBe(false);
		},
	);
});

// ---------------------------------------------------------------------------
// killChannel: a killed terminal stays listed as dead, as the hub keeps it
// ---------------------------------------------------------------------------

describe("useChannelsStore — killChannel", () => {
	it("kills on the hub and keeps the terminal listed as dead, until it is deleted", async () => {
		const liveRow = {
			id: "ch-kill",
			session_id: "sess-1",
			shell: "/bin/bash",
			cols: 80,
			rows: 24,
			status: "live",
			created_at: "2026-01-01T00:00:00Z",
			updated_at: "2026-01-01T00:00:00Z",
		};
		const requests: Array<{ url: string; method: string }> = [];
		mockFetch.mockImplementation((url: string, init?: { method?: string }) => {
			requests.push({ url, method: init?.method ?? "GET" });
			const body = url.includes("/api/groups") ? [] : [liveRow];
			return Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
		});
		const store = useChannelsStore();
		await store.fetchChannels("host-1");

		await store.killChannel("ch-kill");

		expect(requests).toContainEqual({
			url: expect.stringContaining("/api/channels/ch-kill"),
			method: "DELETE",
		});
		// Removing it only here made it come back as dead at the next launch.
		expect(store.channels.find((c) => c.id === "ch-kill")?.status).toBe("dead");
	});
});

// ---------------------------------------------------------------------------
// restartChannel — saying why it failed
// ---------------------------------------------------------------------------
//
// A Restart on a Raspberry Pi terminal failed in the hub with a reason, and the
// store caught it and returned false: the button did nothing, visibly.

describe("useChannelsStore — restartChannel failures", () => {
	/** A hub that answers every SPAWN with this ERROR, or with SPAWN_OK. */
	function hubAnswering(
		answer: { code: string; message: string; [field: string]: unknown } | "ok",
	): void {
		const listeners = new Map<string, ((msg: unknown) => void)[]>();
		const sessionStore = useSessionStore();
		// @ts-expect-error — overwrite reactive wsClient for test
		sessionStore.wsClient = {
			on: vi.fn((type: string, cb: (msg: unknown) => void) => {
				listeners.set(type, [...(listeners.get(type) ?? []), cb]);
				return () => {
					listeners.set(
						type,
						(listeners.get(type) ?? []).filter((c) => c !== cb),
					);
				};
			}),
			send: vi.fn(() => {
				if (answer === "ok") {
					for (const cb of listeners.get("SPAWN_OK") ?? []) {
						cb({ type: "SPAWN_OK", channelId: "ch-dead" });
					}
				} else {
					for (const cb of listeners.get("ERROR") ?? []) cb({ type: "ERROR", ...answer });
				}
			}),
		};
	}

	beforeEach(() => {
		localStorageMap.set("lasterm_token", "test-token");
		mockFetch.mockImplementation(() =>
			Promise.resolve({ ok: true, json: () => Promise.resolve([]) }),
		);
	});

	it("keeps the hub's reason, without the code in front of it", async () => {
		hubAnswering({
			code: "SSH_CONNECT_FAILED",
			message: "The remote agent daemon did not answer. It says: unexpected argument",
		});
		const store = useChannelsStore();

		const ok = await store.restartChannel("ch-dead", "host-pi");

		expect(ok).toBe(false);
		expect(store.restartFailures.get("ch-dead")).toEqual({
			reason: "The remote agent daemon did not answer. It says: unexpected argument",
		});
	});

	it("forgets the reason once the terminal comes back", async () => {
		const store = useChannelsStore();
		hubAnswering({ code: "SSH_CONNECT_FAILED", message: "Agent HELLO timeout" });
		await store.restartChannel("ch-dead", "host-pi");
		expect(store.restartFailures.has("ch-dead")).toBe(true);

		hubAnswering("ok");
		const ok = await store.restartChannel("ch-dead", "host-pi");

		expect(ok).toBe(true);
		expect(store.restartFailures.has("ch-dead")).toBe(false);
	});

	// The person cancelled the passphrase the host asked for: nothing failed,
	// and the card stays without a "Could not restart it" line (#812).
	it("keeps no reason when the person cancelled the prompt", async () => {
		const store = useChannelsStore();
		hubAnswering({ code: "SSH_CONNECT_FAILED", message: "Agent HELLO timeout" });
		await store.restartChannel("ch-dead", "host-pi");
		expect(store.restartFailures.has("ch-dead")).toBe(true);

		hubAnswering({
			code: ErrorCode.AUTH_CANCELLED,
			message: "Authentication cancelled by user",
		});
		const ok = await store.restartChannel("ch-dead", "host-pi");

		expect(ok).toBe(false);
		expect(store.restartFailures.has("ch-dead")).toBe(false);
	});

	// The terminal did not fail: its host is away, which its pane waits out
	// (#605). The status the hub gives with it is the freshest word on that host.
	it("keeps that the host is away, and what the hub says of its session", async () => {
		const hosts = useHostsStore();
		hosts.updateSessionStatus("host-pi", "active");
		hubAnswering({
			code: "HOST_UNREACHABLE",
			message: "raspberrypi cannot be reached right now.",
			hostId: "host-pi",
			hostStatus: "disconnected",
			channelId: "ch-dead",
		});
		const store = useChannelsStore();

		expect(await store.restartChannel("ch-dead", "host-pi")).toBe(false);

		expect(store.restartFailures.get("ch-dead")).toEqual({
			reason: "raspberrypi cannot be reached right now.",
			hostAway: { hostId: "host-pi" },
		});
		expect(hosts.isHostConnected("host-pi")).toBe(false);
	});

	// A live terminal restarts over REST, which says the same with its status code.
	it("reads the restart route's refusal the same way", async () => {
		const hosts = useHostsStore();
		hosts.updateSessionStatus("host-pi", "active");
		const store = useChannelsStore();
		store.channels = [
			{
				id: "ch-live",
				sessionId: "sess-1",
				hostId: "host-pi",
				groupId: null,
				title: null,
				icon: null,
				shell: "/bin/bash",
				cols: 80,
				rows: 24,
				status: "live",
				createdAt: "2026-01-01T00:00:00Z",
				updatedAt: "2026-01-01T00:00:00Z",
			} as never,
		];
		mockFetch.mockResolvedValueOnce({
			ok: false,
			status: 503,
			json: () =>
				Promise.resolve({
					error: {
						code: "HOST_UNREACHABLE",
						message: "raspberrypi cannot be reached right now.",
						host_id: "host-pi",
						host_status: "disconnected",
					},
				}),
		});

		expect(await store.restartChannel("ch-live")).toBe(false);

		expect(store.restartFailures.get("ch-live")).toEqual({
			reason: "raspberrypi cannot be reached right now.",
			hostAway: { hostId: "host-pi" },
		});
		expect(hosts.isHostConnected("host-pi")).toBe(false);

		// Any other refusal says only that the hub could not.
		mockFetch.mockResolvedValueOnce({
			ok: false,
			status: 503,
			json: () => Promise.resolve({ error: { code: "RESTART_FAILED", message: "Unable" } }),
		});
		expect(await store.restartChannel("ch-live")).toBe(false);
		expect(store.restartFailures.get("ch-live")).toEqual({
			reason: "The hub could not restart it (503).",
		});
	});
});

// ---------------------------------------------------------------------------
// spawnChannel — several terminals brought back at once (#605)
// ---------------------------------------------------------------------------
//
// When a host comes back, every pane waiting on it brings its terminal back
// at once. The socket carries their answers in any order, and each spawn took
// the first to come for its own.

describe("useChannelsStore — several terminals brought back at once (#605)", () => {
	function socket(): { emit: (msg: Record<string, unknown>) => void } {
		const listeners = new Map<string, ((msg: unknown) => void)[]>();
		const sessionStore = useSessionStore();
		// @ts-expect-error — overwrite reactive wsClient for test
		sessionStore.wsClient = {
			on: vi.fn((type: string, cb: (msg: unknown) => void) => {
				listeners.set(type, [...(listeners.get(type) ?? []), cb]);
				return () => {
					listeners.set(
						type,
						(listeners.get(type) ?? []).filter((c) => c !== cb),
					);
				};
			}),
			send: vi.fn(),
		};
		return {
			emit: (msg) => {
				for (const cb of listeners.get(msg.type as string) ?? []) cb(msg);
			},
		};
	}

	beforeEach(() => {
		localStorageMap.set("lasterm_token", "test-token");
		mockFetch.mockResolvedValue({ ok: true, json: () => Promise.resolve([]) });
	});

	it("takes only its own terminal's answer", async () => {
		const hub = socket();
		const store = useChannelsStore();
		const a = store.spawnChannel("host-pi", { select: false, reuseChannelId: "pi-a" });
		const b = store.spawnChannel("host-pi", { select: false, reuseChannelId: "pi-b" });
		const settledA = vi.fn();
		void a.then(settledA, settledA);

		hub.emit({ type: "SPAWN_OK", channelId: "pi-b", hostId: "host-pi" });
		await expect(b).resolves.toBe("pi-b");
		await Promise.resolve();
		expect(settledA).not.toHaveBeenCalled();

		// Nor is it refused for another one.
		hub.emit({
			type: "ERROR",
			code: "CHANNEL_NOT_REUSABLE",
			message: "Cannot bring that terminal back: it is already starting.",
			channelId: "pi-b",
		});
		await Promise.resolve();
		expect(settledA).not.toHaveBeenCalled();

		hub.emit({ type: "SPAWN_OK", channelId: "pi-a", hostId: "host-pi" });
		await expect(a).resolves.toBe("pi-a");
	});

	it("takes no answer about another host", async () => {
		const hub = socket();
		const store = useChannelsStore();
		const spawned = store.spawnChannel("host-pi", { select: false });
		const settled = vi.fn();
		void spawned.then(settled, settled);

		hub.emit({ type: "SPAWN_OK", channelId: "nas-1", hostId: "host-nas" });
		hub.emit({ type: "ERROR", code: "HOST_UNREACHABLE", message: "NAS", hostId: "host-nas" });
		await Promise.resolve();
		expect(settled).not.toHaveBeenCalled();

		hub.emit({ type: "SPAWN_OK", channelId: "pi-1", hostId: "host-pi" });
		await expect(spawned).resolves.toBe("pi-1");
	});
});

// ---------------------------------------------------------------------------
// spawnChannel — answered by its own answers only (#777)
// ---------------------------------------------------------------------------
//
// A window's socket carries every ERROR the hub has for it: another pane's
// ATTACH refused, a write lock denied, an input refused. Most name no host, and
// a SPAWN waiting on its answer took the first of them for its own failure.

/** A socket the test answers as the hub, for the store's SPAWNs. */
function socket(): {
	emit: (msg: Record<string, unknown>) => void;
	/** The request ids of the SPAWNs sent, in order. */
	spawns: () => unknown[];
} {
	const listeners = new Map<string, ((msg: unknown) => void)[]>();
	const send = vi.fn();
	const sessionStore = useSessionStore();
	// @ts-expect-error — overwrite reactive wsClient for test
	sessionStore.wsClient = {
		on: vi.fn((type: string, cb: (msg: unknown) => void) => {
			listeners.set(type, [...(listeners.get(type) ?? []), cb]);
			return () => {
				listeners.set(
					type,
					(listeners.get(type) ?? []).filter((c) => c !== cb),
				);
			};
		}),
		send,
	};
	return {
		emit: (msg) => {
			for (const cb of listeners.get(msg.type as string) ?? []) cb(msg);
		},
		spawns: () =>
			send.mock.calls
				.map(([msg]) => msg as Record<string, unknown>)
				.filter((msg) => msg.type === "SPAWN")
				.map((msg) => msg.requestId),
	};
}

describe("useChannelsStore — a SPAWN answered by its own answers only (#777)", () => {
	/** ERRORs the hub sends a window about other things than a SPAWN. */
	const OTHERS = [
		{
			type: "ERROR",
			code: "CHANNEL_DEAD",
			message: "This terminal has ended.",
			channelId: "another-pane",
		},
		{ type: "ERROR", code: "WRITE_LOCK_DENIED", message: "Not the write-lock holder" },
		{ type: "ERROR", code: "INVALID_INPUT", message: "Invalid channelId" },
	];

	beforeEach(() => {
		localStorageMap.set("lasterm_token", "test-token");
		mockFetch.mockResolvedValue({ ok: true, json: () => Promise.resolve([]) });
	});

	describe("from a hub that names its answers", () => {
		beforeEach(() => {
			useSessionStore().hubEchoesSpawnRequestId = true;
		});

		it("names each SPAWN it sends", () => {
			const hub = socket();
			const store = useChannelsStore();

			void store.spawnChannel("host-1", { select: false }).catch(() => {});
			void store.spawnChannel("host-1", { select: false }).catch(() => {});

			const [first, second] = hub.spawns();
			expect(first).toEqual(expect.any(String));
			expect(second).toEqual(expect.any(String));
			expect(first).not.toBe(second);
		});

		it("is not failed by an ERROR about something else, which names no host", async () => {
			const hub = socket();
			const store = useChannelsStore();
			const spawned = store.spawnChannel("host-1", { select: false });
			const settled = vi.fn();
			void spawned.then(settled, settled);

			for (const other of OTHERS) hub.emit(other);
			await Promise.resolve();
			expect(settled).not.toHaveBeenCalled();

			hub.emit({
				type: "SPAWN_OK",
				channelId: "ch-1",
				hostId: "host-1",
				requestId: hub.spawns()[0],
			});
			await expect(spawned).resolves.toBe("ch-1");
		});

		it("is failed by its own ERROR, which names no host either", async () => {
			const hub = socket();
			const store = useChannelsStore();
			const spawned = store.spawnChannel("host-1", { select: false });

			hub.emit({
				type: "ERROR",
				code: "SPAWN_FAILED",
				message: "Agent SPAWN timeout",
				requestId: hub.spawns()[0],
			});

			await expect(spawned).rejects.toMatchObject({ code: "SPAWN_FAILED" });
		});

		it("takes neither the answer nor the refusal of another SPAWN on its host", async () => {
			const hub = socket();
			const store = useChannelsStore();
			const a = store.spawnChannel("host-1", { select: false });
			const b = store.spawnChannel("host-1", { select: false });
			const c = store.spawnChannel("host-1", { select: false });
			const settledA = vi.fn();
			void a.then(settledA, settledA);
			const [idA, idB, idC] = hub.spawns();

			hub.emit({ type: "SPAWN_OK", channelId: "ch-b", hostId: "host-1", requestId: idB });
			await expect(b).resolves.toBe("ch-b");
			hub.emit({
				type: "ERROR",
				code: "SHELL_NOT_FOUND",
				message: "No such shell",
				requestId: idC,
			});
			await expect(c).rejects.toMatchObject({ code: "SHELL_NOT_FOUND" });
			await Promise.resolve();
			expect(settledA).not.toHaveBeenCalled();

			hub.emit({ type: "SPAWN_OK", channelId: "ch-a", hostId: "host-1", requestId: idA });
			await expect(a).resolves.toBe("ch-a");
		});
	});

	// A browser can be served by one hub and talk to another of another version.
	// One older than request ids names no answer, and they are matched as before.
	describe("from a hub that names none", () => {
		it("still takes its answer", async () => {
			const hub = socket();
			const store = useChannelsStore();
			const spawned = store.spawnChannel("host-1", { select: false });

			hub.emit({ type: "SPAWN_OK", channelId: "ch-1", hostId: "host-1" });

			await expect(spawned).resolves.toBe("ch-1");
		});

		it("still fails on an ERROR that names no host", async () => {
			const hub = socket();
			const store = useChannelsStore();
			const spawned = store.spawnChannel("host-1", { select: false });

			hub.emit({ type: "ERROR", code: "SSH_CONNECT_FAILED", message: "Connection refused" });

			await expect(spawned).rejects.toMatchObject({ code: "SSH_CONNECT_FAILED" });
		});
	});
});

// ---------------------------------------------------------------------------
// The host in view: the rail's, and nothing else's (#594)
// ---------------------------------------------------------------------------
//
// Tabs are global, so a pane can bring back a terminal of a host the rail is
// not on: a Restart on its overlay, or the setting answering an end found at
// launch (#592). The SPAWN_OK that followed fetched that host's list, and the
// sidebar showed the Raspberry Pi's terminals under a rail still on "local".
// Clicking "local" did nothing, since the rail was already there.

describe("useChannelsStore — the host in view (#594)", () => {
	function row(id: string, hostId: string, status: string): Record<string, unknown> {
		return {
			id,
			session_id: "sess-1",
			host_id: hostId,
			display_title: id,
			shell: "/bin/bash",
			cols: 80,
			rows: 24,
			status,
			created_at: "2026-01-01T00:00:00Z",
			updated_at: "2026-01-01T00:00:00Z",
		};
	}

	const LOCAL = [row("local-dead", "host-local", "dead"), row("local-live", "host-local", "live")];
	const PI = [row("pi-dead", "host-pi", "dead"), row("pi-live", "host-pi", "live")];

	/** The hub: each host's list, the index of every host, and no groups. */
	function listings(): void {
		mockFetch.mockImplementation((url: string) => {
			const host = /host_id=([^&]+)/.exec(url)?.[1];
			let body: Record<string, unknown>[] = [...LOCAL, ...PI];
			if (url.includes("/api/groups")) body = [];
			else if (host === "host-local") body = LOCAL;
			else if (host === "host-pi") body = PI;
			return Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
		});
	}

	/** A socket whose SPAWNs the test answers, when it says. */
	function spawnsAnsweredByHand(): { answer: (channelId: string) => void } {
		const listeners = new Map<string, ((msg: unknown) => void)[]>();
		const sessionStore = useSessionStore();
		// @ts-expect-error — overwrite reactive wsClient for test
		sessionStore.wsClient = {
			on: vi.fn((type: string, cb: (msg: unknown) => void) => {
				listeners.set(type, [...(listeners.get(type) ?? []), cb]);
				return () => {
					listeners.set(
						type,
						(listeners.get(type) ?? []).filter((c) => c !== cb),
					);
				};
			}),
			send: vi.fn(),
		};
		return {
			answer: (channelId) => {
				for (const cb of listeners.get("SPAWN_OK") ?? []) cb({ type: "SPAWN_OK", channelId });
			},
		};
	}

	/** Every fetch started so far has settled. */
	async function settled(): Promise<void> {
		for (let i = 0; i < 10; i++) await Promise.resolve();
	}

	beforeEach(() => {
		localStorageMap.set("lasterm_token", "test-token");
		listings();
	});

	it("stays on the rail's host when a terminal of another host is brought back", async () => {
		const hub = spawnsAnsweredByHand();
		const hosts = useHostsStore();
		const store = useChannelsStore();
		// What App does when the rail selects a host.
		hosts.selectHost("host-local");
		await store.fetchChannels("host-local");

		// A tab over the Pi's ended terminal, restarted from its pane.
		const restarted = store.restartChannel("pi-dead", "host-pi");
		hub.answer("pi-dead");
		expect(await restarted).toBe(true);
		await settled();

		expect(store.activeHostId).toBe(hosts.selectedHostId);
		expect(store.channels.map((c) => c.id)).toEqual(["local-dead", "local-live"]);
		// The Pi's terminal is still known, as every host's is.
		expect(store.channelIndex.get("pi-dead")?.hostId).toBe("host-pi");
	});

	it("keeps the host the rail moved to when a spawn on the one it left is answered", async () => {
		const hub = spawnsAnsweredByHand();
		const store = useChannelsStore();
		await store.fetchChannels("host-local");

		const spawned = store.spawnChannel("host-local");
		// The rail moves to the Pi before the hub answers.
		await store.fetchChannels("host-pi");
		hub.answer("local-new");
		await spawned;
		await settled();

		expect(store.activeHostId).toBe("host-pi");
		expect(store.channels.map((c) => c.id)).toEqual(["pi-dead", "pi-live"]);
	});

	it("still refreshes its list after a spawn on the host in view", async () => {
		const hub = spawnsAnsweredByHand();
		const store = useChannelsStore();
		await store.fetchChannels("host-local");
		mockFetch.mockClear();

		const spawned = store.spawnChannel("host-local");
		hub.answer("local-new");
		await spawned;
		await settled();

		expect(mockFetch.mock.calls.map(([url]) => String(url))).toContainEqual(
			expect.stringContaining("/api/channels?host_id=host-local"),
		);
	});

	// A pane over a terminal of the host not in view reads its status here:
	// the list does not carry it, and no report may have come this session.
	it("knows that a terminal of a host not in view ended", async () => {
		const store = useChannelsStore();
		await store.fetchChannels("host-local");
		await store.fetchChannels("host-pi");

		// From the list it was in when its host was in view…
		expect(store.statusOf("local-dead")).toBe("dead");

		// …and from the index of every host, at launch.
		setActivePinia(createPinia());
		const fresh = useChannelsStore();
		await fresh.fetchChannels("host-pi");
		await fresh.fetchChannelIndex();
		expect(fresh.statusOf("local-dead")).toBe("dead");
		// That one runs is for the hub's reports to say.
		expect(fresh.statusOf("local-live")).toBeUndefined();
	});

	it("takes the hub's word over the index once it says the terminal runs", async () => {
		const store = useChannelsStore();
		await store.fetchChannels("host-pi");
		await store.fetchChannelIndex();

		store.updateChannelStatus("local-dead", "live");
		expect(store.statusOf("local-dead")).toBe("live");
	});
});

// ---------------------------------------------------------------------------
// A new terminal's spawn belongs to its pending id, whichever pane shows it (#980)
// ---------------------------------------------------------------------------

describe("useChannelsStore — a new terminal's spawn, whichever pane shows it (#980)", () => {
	beforeEach(() => {
		mockFetch.mockResolvedValue({ ok: true, json: () => Promise.resolve([]) });
		useSessionStore().hubEchoesSpawnRequestId = true;
	});

	describe("forgets a pending spawn once no pane shows it and none is in flight", () => {
		it("forgets a pending spawn once no pane shows it and none is in flight: released before any SPAWN", () => {
			socket();
			const store = useChannelsStore();
			store.registerPendingSpawn("pending-1", "host-1");
			expect(store.holdPendingSpawn("pending-1")).toBe("host-1");

			store.releasePendingSpawn("pending-1");

			expect(store.holdPendingSpawn("pending-1")).toBeNull();
		});

		it("forgets a pending spawn once no pane shows it and none is in flight: released after success", async () => {
			const hub = socket();
			const store = useChannelsStore();
			store.registerPendingSpawn("pending-1", "host-1");
			store.holdPendingSpawn("pending-1");
			const run = store.runPendingSpawn("pending-1", 80, 24);
			hub.emit({
				type: "SPAWN_OK",
				channelId: "ch-1",
				hostId: "host-1",
				requestId: hub.spawns()[0],
			});
			await expect(run?.outcome).resolves.toEqual({
				channelId: "ch-1",
				cols: 80,
				rows: 24,
				adaptsInput: false,
				streamsPaste: false,
			});

			store.releasePendingSpawn("pending-1");

			expect(store.holdPendingSpawn("pending-1")).toBeNull();
		});

		it("forgets a pending spawn once no pane shows it and none is in flight: released after a failure", async () => {
			const hub = socket();
			const store = useChannelsStore();
			store.registerPendingSpawn("pending-1", "host-1");
			store.holdPendingSpawn("pending-1");
			const run = store.runPendingSpawn("pending-1", 80, 24);
			hub.emit({
				type: "ERROR",
				code: "SPAWN_FAILED",
				message: "the shell could not start",
				requestId: hub.spawns()[0],
			});
			await expect(run?.outcome).rejects.toMatchObject({ code: "SPAWN_FAILED" });

			store.releasePendingSpawn("pending-1");

			expect(store.holdPendingSpawn("pending-1")).toBeNull();
		});

		it("forgets a pending spawn once no pane shows it and none is in flight: released while running", async () => {
			const hub = socket();
			const store = useChannelsStore();
			store.registerPendingSpawn("pending-1", "host-1");
			store.holdPendingSpawn("pending-1");
			const run = store.runPendingSpawn("pending-1", 80, 24);
			store.releasePendingSpawn("pending-1");

			hub.emit({
				type: "SPAWN_OK",
				channelId: "ch-1",
				hostId: "host-1",
				requestId: hub.spawns()[0],
			});
			await run?.outcome;

			expect(store.holdPendingSpawn("pending-1")).toBeNull();
		});
	});

	it("runs two pending spawns on one host apart", async () => {
		const hub = socket();
		const store = useChannelsStore();
		store.registerPendingSpawn("pending-1", "host-1");
		store.registerPendingSpawn("pending-2", "host-1");
		store.holdPendingSpawn("pending-1");
		store.holdPendingSpawn("pending-2");

		const first = store.runPendingSpawn("pending-1", 80, 24);
		const second = store.runPendingSpawn("pending-2", 100, 30);
		const [idFirst, idSecond] = hub.spawns();
		expect(hub.spawns()).toHaveLength(2);
		hub.emit({ type: "SPAWN_OK", channelId: "ch-2", hostId: "host-1", requestId: idSecond });
		hub.emit({ type: "SPAWN_OK", channelId: "ch-1", hostId: "host-1", requestId: idFirst });

		await expect(first?.outcome).resolves.toEqual({
			channelId: "ch-1",
			cols: 80,
			rows: 24,
			adaptsInput: false,
			streamsPaste: false,
		});
		await expect(second?.outcome).resolves.toEqual({
			channelId: "ch-2",
			cols: 100,
			rows: 30,
			adaptsInput: false,
			streamsPaste: false,
		});
	});
});

describe("useChannelsStore — each end of a terminal (#932)", () => {
	/** A dead row as the hub's list gives it, with E1's end. */
	function rowWithE1(): Record<string, unknown> {
		return {
			id: "ch-end",
			session_id: "sess-1",
			shell: "/bin/bash",
			cols: 80,
			rows: 24,
			status: "dead",
			exit_code: 3,
			end_reason: "killed",
			created_at: "2026-11-21T00:00:00Z",
			updated_at: "2026-11-21T00:00:00Z",
		};
	}

	function listAnswers(rows: Record<string, unknown>[]): void {
		mockFetch.mockImplementation((url: string) => {
			const body = url.includes("/api/groups") ? [] : rows;
			return Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
		});
	}

	async function listedWithE1() {
		listAnswers([rowWithE1()]);
		const store = useChannelsStore();
		await store.fetchChannels("host-1");
		// The list carries no end id: the end's report gives it (#932).
		store.updateChannelStatus("ch-end", "dead", 3, "killed", "E1");
		expect(store.channels.find((c) => c.id === "ch-end")).toMatchObject({
			exitCode: 3,
			endReason: "killed",
			endId: "E1",
		});
		return store;
	}

	it("a newer end replaces a pending one", async () => {
		listAnswers([rowWithE1()]);
		const store = useChannelsStore();
		const fetching = store.fetchChannels("host-1");
		// Heard while the fetch is in flight, the channel not listed yet: held pending.
		store.updateChannelStatus("ch-end", "dead", 3, undefined, "E1");
		store.takeEndedAnswer("ch-end", { endId: "E2", exitCode: 5 });

		await fetching;

		expect(store.channels.find((c) => c.id === "ch-end")).toMatchObject({
			exitCode: 5,
			endId: "E2",
		});
	});

	it("a newer end without a code clears the fetched row", async () => {
		listAnswers([rowWithE1()]);
		const store = useChannelsStore();
		const fetching = store.fetchChannels("host-1");
		store.takeEndedAnswer("ch-end", { endId: "E2" });

		await fetching;

		const listed = store.channels.find((c) => c.id === "ch-end");
		expect(listed?.endId).toBe("E2");
		expect(listed).not.toHaveProperty("exitCode");
		expect(listed).not.toHaveProperty("endReason");
	});

	it("a new run forgets the previous end's code", async () => {
		const store = await listedWithE1();

		store.updateChannelStatus("ch-end", "live");
		expect(store.channels.find((c) => c.id === "ch-end")).not.toHaveProperty("exitCode");
		store.updateChannelStatus("ch-end", "dead", undefined, undefined, "E2");

		const listed = store.channels.find((c) => c.id === "ch-end");
		expect(listed).not.toHaveProperty("exitCode");
		expect(listed?.endId).toBe("E2");
	});

	it("a new run announced by CHANNEL_CREATED forgets the previous end's code", async () => {
		const store = await listedWithE1();

		store.handleChannelCreated(makeCreatedMsg({ channelId: "ch-end", status: "live" }));

		const listed = store.channels.find((c) => c.id === "ch-end");
		expect(listed).not.toHaveProperty("exitCode");
		expect(listed).not.toHaveProperty("endReason");
		expect(listed).not.toHaveProperty("endId");
	});

	it("a newer dead report replaces the previous end", async () => {
		const store = await listedWithE1();

		store.updateChannelStatus("ch-end", "dead", undefined, undefined, "E2");

		const listed = store.channels.find((c) => c.id === "ch-end");
		expect(listed?.endId).toBe("E2");
		expect(listed).not.toHaveProperty("exitCode");
		expect(listed).not.toHaveProperty("endReason");
		expect(store.reportOf("ch-end")).toEqual({ status: "dead", endId: "E2" });
	});
});

describe("useChannelsStore — the end a window holds, kept and cleared (#932)", () => {
	function listAnswers(rows: Record<string, unknown>[]): void {
		mockFetch.mockImplementation((url: string) => {
			const body = url.includes("/api/groups") ? [] : rows;
			return Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
		});
	}

	it("a newer end told again still clears the fetched row", async () => {
		listAnswers([
			{
				id: "ch-again",
				session_id: "sess-1",
				shell: "/bin/bash",
				cols: 80,
				rows: 24,
				status: "dead",
				exit_code: 3,
				end_reason: "killed",
				created_at: "2026-11-21T00:00:00Z",
				updated_at: "2026-11-21T00:00:00Z",
			},
		]);
		const store = useChannelsStore();
		const fetching = store.fetchChannels("host-1");
		store.takeEndedAnswer("ch-again", { endId: "E2" });
		// The same end reported again, as CHANNEL_STATE says it.
		store.updateChannelStatus("ch-again", "dead", undefined, undefined, "E2");

		await fetching;

		const listed = store.channels.find((c) => c.id === "ch-again");
		expect(listed?.endId).toBe("E2");
		expect(listed).not.toHaveProperty("exitCode");
		expect(listed).not.toHaveProperty("endReason");
	});

	it("a terminal created again leaves no end in its report, on any host", () => {
		const store = useChannelsStore();
		store.updateChannelStatus("ch-other", "dead", 3, "killed", "E1");

		store.handleChannelCreated(
			makeCreatedMsg({ channelId: "ch-other", hostId: "a-host-not-in-view", status: "live" }),
		);

		expect(store.reportOf("ch-other")).toEqual({ status: "live" });
		expect(store.endReasonOf("ch-other")).toBeUndefined();
		// Nor in what waits for that host's list: the store holds no end for it
		// any more, so an answer naming E1 is that end, not a repeat.
		store.takeEndedAnswer("ch-other", { endId: "E1", exitCode: 3 });
		expect(store.reportOf("ch-other")).toEqual({ status: "dead", exitCode: 3, endId: "E1" });
	});
});

describe("useChannelsStore — a status heard while a list fetch is in flight (#1091)", () => {
	function row(status: "live" | "dead"): Record<string, unknown> {
		return {
			id: "ch-race",
			session_id: "sess-1",
			shell: "/bin/bash",
			cols: 80,
			rows: 24,
			status,
			created_at: "2026-11-21T00:00:00Z",
			updated_at: "2026-11-21T00:00:00Z",
		};
	}

	/** The store with ch-race listed live, and a list fetch whose rows wait for `release`. */
	async function listedThenFetching(heldRow: Record<string, unknown>) {
		mockFetch.mockImplementation((url: string) => {
			const body = url.includes("/api/groups") ? [] : [row("live")];
			return Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
		});
		const store = useChannelsStore();
		await store.fetchChannels("host-1");
		expect(store.statusOf("ch-race")).toBe("live");

		let release!: () => void;
		const held = new Promise<void>((r) => {
			release = r;
		});
		mockFetch.mockImplementation((url: string) => {
			if (url.includes("/api/groups")) {
				return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
			}
			return held.then(() => ({ ok: true, json: () => Promise.resolve([heldRow]) }));
		});
		const fetching = store.fetchChannels("host-1");
		return { store, fetching, release };
	}

	it("an end heard for a listed terminal outlives the older row the fetch read", async () => {
		const { store, fetching, release } = await listedThenFetching(row("live"));

		store.updateChannelStatus("ch-race", "dead", 0, undefined, "E1");
		release();
		await fetching;

		expect(store.statusOf("ch-race")).toBe("dead");
		expect(store.channels.find((c) => c.id === "ch-race")).toMatchObject({
			status: "dead",
			exitCode: 0,
			endId: "E1",
		});
	});

	it("an end a STATE_SYNC names for a listed terminal outlives the older row", async () => {
		const { store, fetching, release } = await listedThenFetching(row("live"));

		store.applyStateSync([
			{ channelId: "ch-race", sessionId: "sess-1", status: "dead", exitCode: 2 },
		]);
		release();
		await fetching;

		expect(store.channels.find((c) => c.id === "ch-race")).toMatchObject({
			status: "dead",
			exitCode: 2,
		});
	});

	it("a run heard for a listed terminal outlives an older row that had it ended", async () => {
		const { store, fetching, release } = await listedThenFetching({ ...row("dead"), exit_code: 1 });

		store.updateChannelStatus("ch-race", "live");
		release();
		await fetching;

		const listed = store.channels.find((c) => c.id === "ch-race");
		expect(listed?.status).toBe("live");
		expect(listed).not.toHaveProperty("exitCode");
	});

	it("a run a STATE_SYNC names for a listed terminal outlives an older row that had it ended", async () => {
		const { store, fetching, release } = await listedThenFetching({ ...row("dead"), exit_code: 1 });

		store.applyStateSync([{ channelId: "ch-race", sessionId: "sess-1", status: "live" }]);
		release();
		await fetching;

		const listed = store.channels.find((c) => c.id === "ch-race");
		expect(listed?.status).toBe("live");
		expect(listed).not.toHaveProperty("exitCode");
	});

	it("a terminal brought back during the fetch outlives an end heard earlier in it", async () => {
		const { store, fetching, release } = await listedThenFetching(row("live"));

		store.updateChannelStatus("ch-race", "dead", 0, undefined, "E1");
		store.handleChannelCreated(makeCreatedMsg({ channelId: "ch-race", status: "live" }));
		release();
		await fetching;

		const listed = store.channels.find((c) => c.id === "ch-race");
		expect(listed?.status).toBe("live");
		expect(listed).not.toHaveProperty("exitCode");
		expect(listed).not.toHaveProperty("endId");
	});

	it("a run heard after a STATE_SYNC that left the terminal out outlives that sync", async () => {
		const { store, fetching, release } = await listedThenFetching(row("live"));

		store.applyStateSync([]);
		store.updateChannelStatus("ch-race", "live");
		release();
		await fetching;

		expect(store.statusOf("ch-race")).toBe("live");
	});

	it("a STATE_SYNC that leaves the terminal out after a run still marks it dead", async () => {
		const { store, fetching, release } = await listedThenFetching(row("live"));

		store.updateChannelStatus("ch-race", "live");
		store.applyStateSync([]);
		release();
		await fetching;

		expect(store.statusOf("ch-race")).toBe("dead");
	});

	it("why a listed terminal ended, heard during the fetch, outlives the older row", async () => {
		const { store, fetching, release } = await listedThenFetching(row("live"));

		store.updateChannelStatus("ch-race", "dead", 0, "killed", "E1");
		release();
		await fetching;

		expect(store.channels.find((c) => c.id === "ch-race")).toMatchObject({
			status: "dead",
			endReason: "killed",
		});
		expect(store.channelIndex.get("ch-race")?.endReason).toBe("killed");
	});

	it("why a STATE_SYNC says a listed terminal ended outlives the older row", async () => {
		const { store, fetching, release } = await listedThenFetching(row("live"));

		store.applyStateSync([
			{ channelId: "ch-race", sessionId: "sess-1", status: "dead", endReason: "stopped" },
		]);
		release();
		await fetching;

		expect(store.channels.find((c) => c.id === "ch-race")).toMatchObject({
			status: "dead",
			endReason: "stopped",
		});
	});

	it("a terminal brought back after a STATE_SYNC that left it out outlives that sync", async () => {
		const { store, fetching, release } = await listedThenFetching(row("live"));

		store.applyStateSync([]);
		store.handleChannelCreated(makeCreatedMsg({ channelId: "ch-race", status: "live" }));
		release();
		await fetching;

		expect(store.statusOf("ch-race")).toBe("live");
	});

	it("a run heard for an unlisted terminal after a STATE_SYNC that left it out outlives that sync", async () => {
		let release!: () => void;
		const held = new Promise<void>((r) => {
			release = r;
		});
		mockFetch.mockImplementation((url: string) => {
			if (url.includes("/api/groups")) {
				return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
			}
			return held.then(() => ({
				ok: true,
				json: () => Promise.resolve([row("live"), { ...row("live"), id: "ch-other" }]),
			}));
		});
		const store = useChannelsStore();
		const fetching = store.fetchChannels("host-1");

		store.applyStateSync([{ channelId: "ch-other", sessionId: "sess-1", status: "live" }]);
		store.updateChannelStatus("ch-race", "live");
		release();
		await fetching;

		expect(store.statusOf("ch-race")).toBe("live");
	});

	it("an end heard after a STATE_SYNC that left the terminal out keeps the next fetch marking it dead", async () => {
		mockFetch.mockImplementation((url: string) => {
			const body = url.includes("/api/groups") ? [] : [row("live")];
			return Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
		});
		const store = useChannelsStore();
		await store.fetchChannels("host-1");
		store.applyStateSync([]);
		store.updateChannelStatus("ch-race", "dead", 0, undefined, "E1");

		// A later fetch whose row still reads it live.
		await store.fetchChannels("host-1");

		expect(store.statusOf("ch-race")).toBe("dead");
	});

	it("an end without an id heard after a run during the fetch drops the older row's code", async () => {
		const { store, fetching, release } = await listedThenFetching({ ...row("dead"), exit_code: 9 });

		store.updateChannelStatus("ch-race", "live");
		store.applyStateSync([
			{ channelId: "ch-race", sessionId: "sess-1", status: "dead", endReason: "killed" },
		]);
		release();
		await fetching;

		const listed = store.channels.find((c) => c.id === "ch-race");
		expect(listed).toMatchObject({ status: "dead", endReason: "killed" });
		expect(listed).not.toHaveProperty("exitCode");
	});

	it("a terminal created during a first load outlives an older ended row of the same id", async () => {
		let release!: () => void;
		const held = new Promise<void>((r) => {
			release = r;
		});
		mockFetch.mockImplementation((url: string) => {
			if (url.includes("/api/groups")) {
				return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
			}
			return held.then(() => ({
				ok: true,
				json: () => Promise.resolve([{ ...row("dead"), exit_code: 1 }]),
			}));
		});
		const store = useChannelsStore();
		const fetching = store.fetchChannels("host-1");

		store.handleChannelCreated(makeCreatedMsg({ channelId: "ch-race", status: "live" }));
		release();
		await fetching;

		const listed = store.channels.find((c) => c.id === "ch-race");
		expect(listed?.status).toBe("live");
		expect(listed).not.toHaveProperty("exitCode");
	});

	it("an end without an id heard after a run during a first load drops the older row's code", async () => {
		let release!: () => void;
		const held = new Promise<void>((r) => {
			release = r;
		});
		mockFetch.mockImplementation((url: string) => {
			if (url.includes("/api/groups")) {
				return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
			}
			return held.then(() => ({
				ok: true,
				json: () => Promise.resolve([{ ...row("dead"), exit_code: 9 }]),
			}));
		});
		const store = useChannelsStore();
		const fetching = store.fetchChannels("host-1");

		store.updateChannelStatus("ch-race", "live");
		store.applyStateSync([
			{ channelId: "ch-race", sessionId: "sess-1", status: "dead", endReason: "killed" },
		]);
		release();
		await fetching;

		const listed = store.channels.find((c) => c.id === "ch-race");
		expect(listed?.status).toBe("dead");
		expect(listed).not.toHaveProperty("exitCode");
	});

	/** ch-race listed live, then two overlapping fetches whose rows read it live, each released by its own call. */
	async function listedThenTwoFetches() {
		mockFetch.mockImplementation((url: string) => {
			const body = url.includes("/api/groups") ? [] : [row("live")];
			return Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
		});
		const store = useChannelsStore();
		await store.fetchChannels("host-1");

		const releases: Array<() => void> = [];
		mockFetch.mockImplementation((url: string) => {
			if (url.includes("/api/groups")) {
				return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
			}
			const held = new Promise<void>((r) => {
				releases.push(r);
			});
			return held.then(() => ({ ok: true, json: () => Promise.resolve([row("live")]) }));
		});
		return { store, releases };
	}

	it("of two overlapping fetches, the newer keeps an end heard after it started", async () => {
		const { store, releases } = await listedThenTwoFetches();
		const first = store.fetchChannels("host-1");
		store.updateChannelStatus("ch-race", "dead", 0, undefined, "E1");
		const second = store.fetchChannels("host-1");
		store.updateChannelStatus("ch-race", "dead", 7, undefined, "E2");

		releases[0]?.();
		releases[1]?.();
		await Promise.all([first, second]);

		expect(store.channels.find((c) => c.id === "ch-race")).toMatchObject({
			status: "dead",
			exitCode: 7,
			endId: "E2",
		});
	});

	it("of two overlapping fetches, an end heard before the newer started gives way to its rows", async () => {
		const { store, releases } = await listedThenTwoFetches();
		const first = store.fetchChannels("host-1");
		store.updateChannelStatus("ch-race", "dead", 0, undefined, "E1");
		const second = store.fetchChannels("host-1");

		releases[0]?.();
		releases[1]?.();
		await Promise.all([first, second]);

		expect(store.statusOf("ch-race")).toBe("live");
	});

	it("a status heard before the fetch started gives way to the fetch's rows", async () => {
		mockFetch.mockImplementation((url: string) => {
			const body = url.includes("/api/groups") ? [] : [row("live")];
			return Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
		});
		const store = useChannelsStore();
		await store.fetchChannels("host-1");
		store.updateChannelStatus("ch-race", "dead", 0, undefined, "E1");

		// Brought back since: the hub's list now reads it live.
		await store.fetchChannels("host-1");

		expect(store.statusOf("ch-race")).toBe("live");
	});
});

describe("useChannelsStore — a channel deleted while a list fetch is in flight (#1104)", () => {
	function row(id: string, status: "live" | "dead"): Record<string, unknown> {
		return {
			id,
			session_id: `sess-${id}`,
			shell: "/bin/bash",
			cols: 80,
			rows: 24,
			status,
			created_at: "2026-11-21T00:00:00Z",
			updated_at: "2026-11-21T00:00:00Z",
		};
	}

	/** Listed rows, then a list fetch whose (older) rows wait for `release`; DELETEs succeed. */
	async function listedThenFetching(listed: Record<string, unknown>[]) {
		const ok = (body: unknown) => Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
		mockFetch.mockImplementation((url: string) => ok(url.includes("/api/groups") ? [] : listed));
		const store = useChannelsStore();
		await store.fetchChannels("host-1");

		let release!: () => void;
		const held = new Promise<void>((r) => {
			release = r;
		});
		mockFetch.mockImplementation((url: string, init?: { method?: string }) => {
			if (init?.method === "DELETE") return ok({ purged: 1, purged_ids: ["ch-a"] });
			if (url.includes("/api/groups")) return ok([]);
			return held.then(() => ({ ok: true, json: () => Promise.resolve(listed) }));
		});
		const fetching = store.fetchChannels("host-1");
		return { store, fetching, release };
	}

	it("a channel deleted after the fetch started stays out of its result", async () => {
		const { store, fetching, release } = await listedThenFetching([
			row("ch-a", "dead"),
			row("ch-b", "live"),
		]);

		expect(await store.deleteChannel("ch-a")).toBe(true);
		release();
		await fetching;

		expect(store.channels.map((c) => c.id)).toEqual(["ch-b"]);
	});

	it("dead channels purged after the fetch started stay out of its result", async () => {
		const { store, fetching, release } = await listedThenFetching([
			row("ch-a", "dead"),
			row("ch-b", "live"),
		]);

		expect(await store.purgeDeadChannels(["ch-a"])).toEqual(["ch-a"]);
		release();
		await fetching;

		expect(store.channels.map((c) => c.id)).toEqual(["ch-b"]);
	});

	// The purge removes what the hub says it purged, not the ids read before the request (#1108).
	// Wrong implementation: remove and tombstone the ids captured before the DELETE.
	it("a channel revived while the purge was in flight stays listed", async () => {
		const { store, fetching, release } = await listedThenFetching([row("ch-a", "dead")]);
		let answer!: () => void;
		const hubAnswer = new Promise<void>((r) => {
			answer = r;
		});
		const held = mockFetch.getMockImplementation() as (
			u: string,
			i?: { method?: string },
		) => unknown;
		mockFetch.mockImplementation((url: string, init?: { method?: string }) =>
			init?.method === "DELETE"
				? hubAnswer.then(() => ({
						ok: true,
						json: () => Promise.resolve({ ok: true, purged: 0, purged_ids: [] }),
					}))
				: held(url, init),
		);

		const purging = store.purgeDeadChannels(["ch-a"]);
		store.updateChannelStatus("ch-a", "live");
		answer();
		expect(await purging).toEqual([]);
		release();
		await fetching;

		expect(store.channels.map((c) => [c.id, c.status])).toEqual([["ch-a", "live"]]);
		expect(store.channelHostMap.get("ch-a")).toBe("host-1");
	});

	// Wrong implementation: remove every channel ended by the time the hub answers.
	it("a channel that ended while the purge of another was in flight stays", async () => {
		const { store, fetching, release } = await listedThenFetching([
			row("ch-a", "dead"),
			row("ch-b", "live"),
		]);
		const held = mockFetch.getMockImplementation() as (
			u: string,
			i?: { method?: string },
		) => unknown;
		let answer!: () => void;
		const hubAnswer = new Promise<void>((r) => {
			answer = r;
		});
		mockFetch.mockImplementation((url: string, init?: { method?: string }) =>
			init?.method === "DELETE"
				? hubAnswer.then(() => ({
						ok: true,
						json: () => Promise.resolve({ ok: true, purged: 1, purged_ids: ["ch-a"] }),
					}))
				: held(url, init),
		);

		const purging = store.purgeDeadChannels(["ch-a"]);
		store.updateChannelStatus("ch-b", "dead", 0);
		answer();
		expect(await purging).toEqual(["ch-a"]);
		release();
		await fetching;

		expect(store.channels.map((c) => c.id)).toEqual(["ch-b"]);
		expect(store.channelHostMap.has("ch-a")).toBe(false);
		expect(store.channelHostMap.has("ch-b")).toBe(true);
	});

	// Wrong implementation: with no ids in the answer, fall back to the ids read before the request.
	it.each([
		["an unreadable answer", () => Promise.reject(new Error("bad body"))],
		["an answer without ids", () => Promise.resolve({ ok: true, purged: 1 })],
	])("%s removes nothing and names nothing", async (_name, body) => {
		const { store, fetching, release } = await listedThenFetching([row("ch-a", "dead")]);
		const held = mockFetch.getMockImplementation() as (
			u: string,
			i?: { method?: string },
		) => unknown;
		mockFetch.mockImplementation((url: string, init?: { method?: string }) =>
			init?.method === "DELETE" ? Promise.resolve({ ok: true, json: body }) : held(url, init),
		);

		expect(await store.purgeDeadChannels(["ch-a"])).toEqual([]);
		release();
		await fetching;

		expect(store.channels.map((c) => c.id)).toEqual(["ch-a"]);
	});

	it("a channel created again after its deletion is listed again", async () => {
		const { store, fetching, release } = await listedThenFetching([row("ch-a", "dead")]);

		await store.deleteChannel("ch-a");
		store.handleChannelCreated({
			type: "CHANNEL_CREATED",
			channelId: "ch-a",
			sessionId: "sess-new",
			hostId: "host-1",
			cols: 80,
			rows: 24,
			status: "live",
			createdAt: "2026-11-21T00:01:00Z",
			updatedAt: "2026-11-21T00:01:00Z",
		} as Parameters<typeof store.handleChannelCreated>[0]);
		release();
		await fetching;

		expect(store.statusOf("ch-a")).toBe("live");
	});

	it("a channel created again during the fetch keeps its own session and size, not the listed row's", async () => {
		const { store, fetching, release } = await listedThenFetching([row("ch-a", "dead")]);

		store.handleChannelCreated({
			type: "CHANNEL_CREATED",
			channelId: "ch-a",
			sessionId: "sess-new",
			hostId: "host-1",
			cols: 132,
			rows: 43,
			status: "live",
			createdAt: "2026-11-21T00:01:00Z",
			updatedAt: "2026-11-21T00:01:00Z",
		} as Parameters<typeof store.handleChannelCreated>[0]);
		release();
		await fetching;

		const ch = store.channels.find((c) => c.id === "ch-a");
		expect(ch?.status).toBe("live");
		expect(ch?.sessionId).toBe("sess-new");
		expect(ch?.cols).toBe(132);
		expect(ch?.rows).toBe(43);
	});

	it("a status heard after the re-creation keeps the re-created session and size", async () => {
		const { store, fetching, release } = await listedThenFetching([row("ch-a", "dead")]);

		store.handleChannelCreated({
			type: "CHANNEL_CREATED",
			channelId: "ch-a",
			sessionId: "sess-new",
			hostId: "host-1",
			cols: 132,
			rows: 43,
			status: "live",
			createdAt: "2026-11-21T00:01:00Z",
			updatedAt: "2026-11-21T00:01:00Z",
		} as Parameters<typeof store.handleChannelCreated>[0]);
		store.updateChannelStatus("ch-a", "live");
		release();
		await fetching;

		const ch = store.channels.find((c) => c.id === "ch-a");
		expect(ch?.sessionId).toBe("sess-new");
		expect(ch?.cols).toBe(132);
		expect(ch?.rows).toBe(43);
	});

	it("a title set after a new channel's creation is not undone when the fetch commits", async () => {
		const { store, fetching, release } = await listedThenFetching([row("ch-b", "live")]);

		store.handleChannelCreated({
			type: "CHANNEL_CREATED",
			channelId: "ch-new",
			sessionId: "sess-new",
			hostId: "host-1",
			cols: 80,
			rows: 24,
			status: "live",
			displayTitle: "creation title",
			createdAt: "2026-11-21T00:01:00Z",
			updatedAt: "2026-11-21T00:01:00Z",
		} as Parameters<typeof store.handleChannelCreated>[0]);
		store.setDisplayTitle("ch-new", "later title");
		release();
		await fetching;

		expect(store.channels.find((c) => c.id === "ch-new")?.displayTitle).toBe("later title");
	});

	it("the latest of two creations during the fetch wins", async () => {
		const { store, fetching, release } = await listedThenFetching([row("ch-a", "dead")]);
		const created = (sessionId: string, cols: number) =>
			({
				type: "CHANNEL_CREATED",
				channelId: "ch-a",
				sessionId,
				hostId: "host-1",
				cols,
				rows: 24,
				status: "live",
				createdAt: "2026-11-21T00:01:00Z",
				updatedAt: "2026-11-21T00:01:00Z",
			}) as Parameters<typeof store.handleChannelCreated>[0];

		store.handleChannelCreated(created("sess-1", 100));
		store.handleChannelCreated(created("sess-2", 120));
		release();
		await fetching;

		const ch = store.channels.find((c) => c.id === "ch-a");
		expect(ch?.sessionId).toBe("sess-2");
		expect(ch?.cols).toBe(120);
	});

	it("a purge answered after another host's list was fetched leaves that host's channels alone", async () => {
		const ok = (body: unknown) => Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
		const rowsOf: Record<string, Record<string, unknown>[]> = {
			"host-1": [row("ch-a", "dead")],
			"host-2": [row("ch-b", "dead")],
		};
		mockFetch.mockImplementation((url: string) => {
			if (url.includes("/api/groups")) return ok([]);
			return ok(rowsOf[new URL(url, "http://hub.test").searchParams.get("host_id") ?? ""]);
		});
		const store = useChannelsStore();
		await store.fetchChannels("host-1");

		let answer!: () => void;
		const purgeAnswer = new Promise<void>((r) => {
			answer = r;
		});
		let release!: () => void;
		const held = new Promise<void>((r) => {
			release = r;
		});
		mockFetch.mockImplementation((url: string, init?: { method?: string }) => {
			if (init?.method === "DELETE") {
				return purgeAnswer.then(() => ({
					ok: true,
					json: () => Promise.resolve({ purged: 1, purged_ids: ["ch-a"] }),
				}));
			}
			if (url.includes("/api/groups")) return ok([]);
			const hostId = new URL(url, "http://hub.test").searchParams.get("host_id") ?? "";
			return hostId === "host-2" && holdHost2
				? held.then(() => ({ ok: true, json: () => Promise.resolve(rowsOf[hostId]) }))
				: ok(rowsOf[hostId]);
		});
		let holdHost2 = false;
		const purging = store.purgeDeadChannels(["ch-a"]);
		// Host 2 is in view, with a refresh of its list in flight, when host 1's purge is answered.
		await store.fetchChannels("host-2");
		holdHost2 = true;
		const refreshing = store.fetchChannels("host-2");
		answer();
		await purging;
		release();
		await refreshing;

		expect(store.channels.map((c) => c.id)).toEqual(["ch-b"]);
	});

	it("a deletion before the fetch started does not affect it", async () => {
		const { store, fetching, release } = await listedThenFetching([row("ch-a", "dead")]);
		release();
		await fetching;
		await store.deleteChannel("ch-a");

		// The hub lists it again (e.g. the delete was not applied there).
		await store.fetchChannels("host-1");

		expect(store.channels.map((c) => c.id)).toEqual(["ch-a"]);
	});
});

describe("useChannelsStore — a title set while a list fetch is in flight (#1122)", () => {
	function row(): Record<string, unknown> {
		return {
			id: "ch-t",
			session_id: "sess-old",
			shell: "/bin/bash",
			cols: 80,
			rows: 24,
			status: "dead",
			display_title: "old display",
			dynamic_title: "old dynamic",
			process_title: "old process",
			created_at: "2026-11-21T00:00:00Z",
			updated_at: "2026-11-21T00:00:00Z",
		};
	}

	function created(extra: Record<string, unknown> = {}) {
		return {
			type: "CHANNEL_CREATED",
			channelId: "ch-t",
			sessionId: "sess-new",
			hostId: "host-1",
			cols: 132,
			rows: 43,
			status: "live",
			displayTitle: "creation title",
			createdAt: "2026-11-21T00:01:00Z",
			updatedAt: "2026-11-21T00:02:00Z",
			...extra,
		} as unknown as Parameters<ReturnType<typeof useChannelsStore>["handleChannelCreated"]>[0];
	}

	/** ch-t listed, then a list fetch whose (older) row waits for `release`. */
	async function listedThenFetching(before?: (store: ReturnType<typeof useChannelsStore>) => void) {
		const ok = (body: unknown) => Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
		mockFetch.mockImplementation((url: string) => ok(url.includes("/api/groups") ? [] : [row()]));
		const store = useChannelsStore();
		await store.fetchChannels("host-1");
		before?.(store);

		let release!: () => void;
		const held = new Promise<void>((r) => {
			release = r;
		});
		mockFetch.mockImplementation((url: string) =>
			url.includes("/api/groups")
				? ok([])
				: held.then(() => ({ ok: true, json: () => Promise.resolve([row()]) })),
		);
		const fetching = store.fetchChannels("host-1");
		return { store, fetching, release };
	}

	it("each title set after the fetch started outlives the older row", async () => {
		const { store, fetching, release } = await listedThenFetching();

		store.setDisplayTitle("ch-t", "new display");
		store.setDynamicTitle("ch-t", "new dynamic");
		store.updateProcessTitle("ch-t", "new process");
		release();
		await fetching;

		expect(store.channels.find((c) => c.id === "ch-t")).toMatchObject({
			displayTitle: "new display",
			dynamicTitle: "new dynamic",
			processTitle: "new process",
		});
	});

	it.each([
		["display", "displayTitle", "setDisplayTitle"],
		["dynamic", "dynamicTitle", "setDynamicTitle"],
		["process", "processTitle", "updateProcessTitle"],
	] as const)(
		"a %s title set to the value the store already held still outlives the older row",
		async (_name, field, setter) => {
			const { store, fetching, release } = await listedThenFetching((s) =>
				s[setter]("ch-t", "local"),
			);

			store[setter]("ch-t", "local");
			release();
			await fetching;

			expect(store.channels.find((c) => c.id === "ch-t")?.[field]).toBe("local");
		},
	);

	it.each([
		["displayTitle", "setDisplayTitle"],
		["dynamicTitle", "setDynamicTitle"],
		["processTitle", "updateProcessTitle"],
	] as const)(
		"a %s set for a terminal no list holds yet outlives the row the fetch lists",
		async (field, setter) => {
			const ok = (body: unknown) =>
				Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
			let release!: () => void;
			const held = new Promise<void>((r) => {
				release = r;
			});
			mockFetch.mockImplementation((url: string) =>
				url.includes("/api/groups")
					? ok([])
					: held.then(() => ({ ok: true, json: () => Promise.resolve([row()]) })),
			);
			const store = useChannelsStore();
			const fetching = store.fetchChannels("host-1");

			store[setter]("ch-t", "heard early");
			release();
			await fetching;

			expect(store.channels.find((c) => c.id === "ch-t")?.[field]).toBe("heard early");
		},
	);

	it("a re-creation that tells no title leaves the listed row's title in place", async () => {
		const { store, fetching, release } = await listedThenFetching();

		store.handleChannelCreated(created({ displayTitle: undefined }));
		release();
		await fetching;

		expect(store.channels.find((c) => c.id === "ch-t")).toMatchObject({
			sessionId: "sess-new",
			displayTitle: "old display",
		});
	});

	it("a title set after a re-creation outlives both the row and the creation's title", async () => {
		const { store, fetching, release } = await listedThenFetching();

		store.handleChannelCreated(created());
		store.setDisplayTitle("ch-t", "after creation");
		release();
		await fetching;

		expect(store.channels.find((c) => c.id === "ch-t")).toMatchObject({
			sessionId: "sess-new",
			cols: 132,
			displayTitle: "after creation",
		});
	});

	it("a re-creation's title and time outlive the older row, over a title set before it", async () => {
		const { store, fetching, release } = await listedThenFetching();

		store.setDisplayTitle("ch-t", "before creation");
		store.handleChannelCreated(created());
		release();
		await fetching;

		expect(store.channels.find((c) => c.id === "ch-t")).toMatchObject({
			displayTitle: "creation title",
			updatedAt: "2026-11-21T00:02:00Z",
		});
	});

	it("a status heard after a title leaves the title in place", async () => {
		const { store, fetching, release } = await listedThenFetching();

		store.setDisplayTitle("ch-t", "new display");
		store.updateChannelStatus("ch-t", "live");
		release();
		await fetching;

		expect(store.channels.find((c) => c.id === "ch-t")).toMatchObject({
			status: "live",
			displayTitle: "new display",
		});
	});

	it("a title set before the fetch started is the row's to tell", async () => {
		const ok = (body: unknown) => Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
		mockFetch.mockImplementation((url: string) => ok(url.includes("/api/groups") ? [] : [row()]));
		const store = useChannelsStore();
		await store.fetchChannels("host-1");

		store.setDisplayTitle("ch-t", "stale local");
		await store.fetchChannels("host-1");

		expect(store.channels.find((c) => c.id === "ch-t")?.displayTitle).toBe("old display");
	});
});
