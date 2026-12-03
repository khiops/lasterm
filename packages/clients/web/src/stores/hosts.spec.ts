import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAuthStore } from "./auth.js";
import { HOSTS_CHANGED_READ_DELAY_MS, SELECTED_HOST_KEY, useHostsStore } from "./hosts.js";
import { useToastStore } from "./toast.js";

function hostRow(id: string, label: string, type = "ssh"): Record<string, unknown> {
	return {
		id,
		label,
		type,
		host_group_id: null,
		sort_order: 0,
		created_at: "2026-01-01T00:00:00Z",
		updated_at: "2026-01-01T00:00:00Z",
	};
}

let hostRows: Record<string, unknown>[] = [];

/** The hub's answer to the hosts and host-groups listings. */
const fetchStub = vi.fn(async (url: string, _init?: RequestInit) => {
	const body = String(url).includes("/api/host-groups") ? [] : hostRows;
	return new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
});

/** A page load: a fresh app state in the same tab, whose sessionStorage outlives it. */
function load(): ReturnType<typeof useHostsStore> {
	setActivePinia(createPinia());
	useAuthStore().setToken("token");
	return useHostsStore();
}

beforeEach(() => {
	sessionStorage.clear();
	localStorage.clear();
	hostRows = [
		hostRow("local", "This machine", "local"),
		hostRow("pi", "Pi"),
		hostRow("nas", "NAS"),
	];
	vi.stubGlobal("fetch", fetchStub);
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("host delete consent (#910)", () => {
	// D7 (#957): the URL a plain delete asks for, and the counts a hub's refusal may carry.
	it.each([[undefined], [{}], [{ force: false }]])(
		"puts no force in the URL when it is asked with %j",
		async (options) => {
			const store = load();
			const fetchSpy = vi
				.spyOn(globalThis, "fetch")
				.mockResolvedValueOnce(new Response(null, { status: 204 }));
			await store.deleteHost("pi", options);
			expect(fetchSpy.mock.calls[0]?.[0]).toBe("/api/hosts/pi");
		},
	);

	it.each([
		["not numbers", { terminals: "2", unreachable: null }],
		["absent", {}],
	])("returns no counts from a refusal whose counts are %s", async (_, counts) => {
		const store = load();
		vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
			new Response(JSON.stringify({ error: { code: "HOST_BUSY", message: "busy", ...counts } }), {
				status: 409,
			}),
		);
		const answer = await store.deleteHost("pi");
		expect(answer).toEqual({ ok: false, status: 409, code: "HOST_BUSY", message: "busy" });
		expect(answer).not.toHaveProperty("terminals");
		expect(answer).not.toHaveProperty("unreachable");
	});

	it.each([
		["terminals alone", { terminals: 2, unreachable: "2" }, { terminals: 2 }],
		["unreachable alone", { terminals: "2", unreachable: 2 }, { unreachable: 2 }],
	])("keeps only the count that is a number: %s", async (_, counts, kept) => {
		const store = load();
		vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
			new Response(JSON.stringify({ error: { code: "HOST_BUSY", message: "busy", ...counts } }), {
				status: 409,
			}),
		);
		expect(await store.deleteHost("pi")).toEqual({
			ok: false,
			status: 409,
			code: "HOST_BUSY",
			message: "busy",
			...kept,
		});
	});

	it("sends force=true and preserves the hub's numerical counts", async () => {
		const store = load();
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
			new Response(
				JSON.stringify({
					error: {
						code: "TERMINALS_WOULD_END",
						message: "still running",
						terminals: 2,
						unreachable: 2,
					},
				}),
				{ status: 409 },
			),
		);
		const answer = await store.deleteHost("pi", { force: true });
		expect(fetchSpy).toHaveBeenCalledWith(
			"/api/hosts/pi?force=true",
			expect.objectContaining({ method: "DELETE" }),
		);
		expect(answer).toEqual({
			ok: false,
			status: 409,
			code: "TERMINALS_WOULD_END",
			message: "still running",
			terminals: 2,
			unreachable: 2,
		});
	});
});

describe("the selected host across a reload (#561)", () => {
	it("comes back on the host the tab was showing", async () => {
		const before = load();
		await before.fetchHosts();
		expect(before.selectedHostId).toBe("local");
		before.selectHost("pi");

		const after = load();
		await after.fetchHosts();

		expect(after.selectedHostId).toBe("pi");
	});

	it("comes back on the first host when the hub no longer has that one", async () => {
		const before = load();
		await before.fetchHosts();
		before.selectHost("nas");

		hostRows = hostRows.filter((row) => row.id !== "nas");
		const after = load();
		await after.fetchHosts();

		expect(after.selectedHostId).toBe("local");
	});

	it("keeps it for the tab alone, so a new tab opens on the first host", async () => {
		const before = load();
		await before.fetchHosts();
		before.selectHost("pi");

		expect(sessionStorage.getItem(SELECTED_HOST_KEY)).toBe("pi");
		expect(localStorage.getItem(SELECTED_HOST_KEY)).toBeNull();
	});

	it("lands on the first host, as before, when the tab's storage refuses", async () => {
		const refused = (): never => {
			throw new DOMException("storage refused", "SecurityError");
		};
		// Stubbed rather than spied on: vi.restoreAllMocks() leaves a spy on
		// happy-dom's Storage in place for the tests after it.
		vi.stubGlobal("sessionStorage", {
			getItem: refused,
			setItem: refused,
			removeItem: refused,
			clear: refused,
		});
		const before = load();
		await before.fetchHosts();
		before.selectHost("pi");

		const after = load();
		await after.fetchHosts();

		expect(after.selectedHostId).toBe("local");
	});
});

describe("a host's connection, asked for (#648)", () => {
	const WINDOW = "01K6480000000000000000WNDW";

	/** The requests the hub was sent, with their bodies. */
	function sent(): Array<{ url: string; body: unknown }> {
		return fetchStub.mock.calls
			.filter(([url]) => /\/(connect|reconnect|disconnect)$/.test(String(url)))
			.map(([url, init]) => ({
				url: String(url),
				body: JSON.parse(String((init as RequestInit | undefined)?.body)),
			}));
	}

	it("asks for each with this window's id, where the questions it raises go", async () => {
		const store = load();
		useAuthStore().setClientId(WINDOW);
		fetchStub.mockClear();

		await store.connectHost("pi");
		await store.connectHost("pi", { resumeTerminal: true });
		await store.reconnectHost("pi", false);
		await store.disconnectHost("pi", true);

		expect(sent()).toEqual([
			{ url: expect.stringMatching(/\/api\/hosts\/pi\/connect$/), body: { client_id: WINDOW } },
			{
				url: expect.stringMatching(/\/api\/hosts\/pi\/connect$/),
				body: { resume_terminal: true, client_id: WINDOW },
			},
			{
				url: expect.stringMatching(/\/api\/hosts\/pi\/reconnect$/),
				body: { force: false, client_id: WINDOW },
			},
			{
				url: expect.stringMatching(/\/api\/hosts\/pi\/disconnect$/),
				body: { force: true, client_id: WINDOW },
			},
		]);
	});

	it("asks to reach only the agent left there, with this window's id (#701)", async () => {
		const store = load();
		useAuthStore().setClientId(WINDOW);
		fetchStub.mockClear();

		await store.connectHost("pi", { daemonOnly: true });

		expect(sent()).toEqual([
			{
				url: expect.stringMatching(/\/api\/hosts\/pi\/connect$/),
				body: { daemon_only: true, client_id: WINDOW },
			},
		]);
	});

	it("hands back what the hub answered, refusal included", async () => {
		const store = load();
		fetchStub.mockImplementationOnce(
			async () =>
				new Response(
					JSON.stringify({
						error: { code: "TERMINALS_WOULD_END", message: "2 terminals…", terminals: 2 },
					}),
					{ status: 409, headers: { "Content-Type": "application/json" } },
				),
		);

		const answer = await store.disconnectHost("pi", false);

		expect(answer).toEqual({
			ok: false,
			status: 409,
			body: { error: { code: "TERMINALS_WOULD_END", message: "2 terminals…", terminals: 2 } },
		});
	});

	it("shows a host its user disconnected apart from one offline or lost", () => {
		const store = load();
		store.hosts = [{ id: "pi", label: "Pi", type: "ssh" } as never];
		store.updateSessionStatus("pi", "disconnected");
		expect(store.getHostStatus("pi")).toBe("error");

		store.rememberDisconnectedByUser("pi", true);
		expect(store.getHostStatus("pi")).toBe("disconnected");
		// Still not connected, for a pane waiting on it.
		expect(store.isHostConnected("pi")).toBe(false);

		store.rememberDisconnectedByUser("pi", false);
		expect(store.getHostStatus("pi")).toBe("error");
	});
});

describe("stop-keeping store", () => {
	it("sets, deletes and replaces the per-host daemon map", () => {
		const store = load();
		expect(store.isConnectedThroughRemoteDaemon("pi")).toBe(false);
		store.rememberConnectedThroughRemoteDaemon("pi", true);
		expect(store.isConnectedThroughRemoteDaemon("pi")).toBe(true);
		store.rememberConnectedThroughRemoteDaemon("pi", undefined);
		expect(store.isConnectedThroughRemoteDaemon("pi")).toBe(false);
		store.rememberConnectedThroughRemoteDaemon("pi", true);
		store.rememberConnectedThroughRemoteDaemon("pi", false);
		expect(store.isConnectedThroughRemoteDaemon("pi")).toBe(false);
		store.setConnectedThroughRemoteDaemon(["pi", "nas"]);
		store.setConnectedThroughRemoteDaemon(["nas"]);
		expect(store.isConnectedThroughRemoteDaemon("pi")).toBe(false);
		expect(store.isConnectedThroughRemoteDaemon("nas")).toBe(true);
	});

	it("posts consent without client_id and converts the returned host for the cache", async () => {
		const store = load();
		await store.fetchHosts();
		useAuthStore().setClientId("window-id");
		const fetch = vi.fn().mockResolvedValue(
			new Response(
				JSON.stringify({
					outcome: "disabled_not_stopped",
					message: "may still run",
					host: { ...hostRow("pi", "Pi"), ssh_remote_daemon: false },
				}),
			),
		);
		vi.stubGlobal("fetch", fetch);
		const answer = await store.stopKeepingAgent("pi", { end_terminals: true, force: true });
		expect(fetch.mock.calls[0]?.[0]).toMatch(/\/api\/hosts\/pi\/agent\/stop-keeping$/);
		expect(JSON.parse(fetch.mock.calls[0]?.[1].body)).toEqual({ end_terminals: true, force: true });
		expect(answer.body.host?.sshRemoteDaemon).toBe(false);
		if (!answer.body.host) throw new Error("missing host");
		store.replaceCachedHost(answer.body.host);
		expect(store.hosts.find((h) => h.id === "pi")?.sshRemoteDaemon).toBe(false);
	});
});

/** The hub's answer to the next request: a refusal in its own words, or a body. */
function answerOnce(status: number, body: unknown): void {
	fetchStub.mockImplementationOnce(
		async () =>
			new Response(body === undefined ? null : JSON.stringify(body), {
				status,
				headers: { "Content-Type": "application/json" },
			}),
	);
}

/** No answer to the next request: the hub is gone. */
function noAnswerOnce(): void {
	fetchStub.mockImplementationOnce(async () => {
		throw new TypeError("Failed to fetch");
	});
}

describe("a host's save, refused (#703)", () => {
	it("hands back the hub's code and message for a label already taken", async () => {
		const store = load();
		await store.fetchHosts();
		answerOnce(409, {
			error: { code: "CONFLICT", message: "Host with this label already exists" },
		});

		const answer = await store.updateHost("pi", { label: "NAS" });

		expect(answer).toEqual({
			ok: false,
			status: 409,
			code: "CONFLICT",
			message: "Host with this label already exists",
		});
		expect(store.hosts.find((h) => h.id === "pi")?.label).toBe("Pi");
	});

	it("hands back why a host reached through its daemon cannot become Windows (#674)", async () => {
		const store = load();
		answerOnce(409, {
			error: {
				code: "DAEMON_CONNECTED",
				message: "Use Stop keeping an agent here to stop the connected daemon.",
			},
		});

		const answer = await store.updateHost("pi", { os: "windows" });

		expect(answer).toMatchObject({
			ok: false,
			code: "DAEMON_CONNECTED",
			message: "Use Stop keeping an agent here to stop the connected daemon.",
		});
	});

	it("says the status when the hub gave no reason", async () => {
		const store = load();
		answerOnce(502, undefined);

		expect(await store.updateHost("pi", { label: "pi2" })).toEqual({
			ok: false,
			status: 502,
			code: null,
			message: "The hub answered 502.",
		});
	});

	it("adds no host the hub refused", async () => {
		const store = load();
		await store.fetchHosts();
		answerOnce(400, {
			error: { code: "VALIDATION_ERROR", message: "Label is required" },
		});

		const answer = await store.createHost({ label: "" });

		expect(answer).toMatchObject({ ok: false, message: "Label is required" });
		expect(store.hosts).toHaveLength(3);
	});

	it("hands back a refused group's reason", async () => {
		const store = load();
		answerOnce(409, {
			error: { code: "CONFLICT", message: "Host group with this name already exists" },
		});

		expect(await store.createHostGroup("Prod")).toMatchObject({
			ok: false,
			code: "CONFLICT",
			message: "Host group with this name already exists",
		});
		expect(store.hostGroups).toEqual([]);
	});

	it("hands back the host it stored, and keeps it in the list", async () => {
		const store = load();
		await store.fetchHosts();
		answerOnce(200, hostRow("pi", "pi2"));

		const answer = await store.updateHost("pi", { label: "pi2" });

		expect(answer).toMatchObject({ ok: true, host: { id: "pi", label: "pi2", sortOrder: 0 } });
		expect(store.hosts.find((h) => h.id === "pi")?.label).toBe("pi2");
	});

	it("throws when the hub does not answer, for the dialog to say so", async () => {
		const store = load();
		fetchStub.mockImplementationOnce(async () => {
			throw new TypeError("Failed to fetch");
		});

		await expect(store.updateHost("pi", { label: "pi2" })).rejects.toThrow("Failed to fetch");
	});
});

describe("the name of a host's group (#731)", () => {
	const STAMP = "2026-01-01T00:00:00Z";
	const prod = { id: "g1", name: "Prod", sortOrder: 0, createdAt: STAMP, updatedAt: STAMP };

	it("is the name of the group its groupId points at, and follows a rename", async () => {
		const store = load();
		store.hostGroups = [{ ...prod }];
		const pi = { id: "pi", label: "Pi", type: "ssh", hostGroupId: "g1" } as never;
		expect(store.getHostGroupName(pi)).toBe("Prod");

		await store.renameHostGroup("g1", "Live");
		expect(store.getHostGroupName(pi)).toBe("Live");
	});

	it("is null for a host in no group, or in one the list no longer has", () => {
		const store = load();
		store.hostGroups = [{ ...prod }];
		expect(store.getHostGroupName({ id: "a", hostGroupId: null } as never)).toBeNull();
		expect(store.getHostGroupName({ id: "b" } as never)).toBeNull();
		expect(store.getHostGroupName({ id: "c", hostGroupId: "gone" } as never)).toBeNull();
	});
});

describe("host and group actions, refused (#734)", () => {
	const STAMP = "2026-01-01T00:00:00Z";
	const prod = { id: "g1", name: "Prod", sortOrder: 0, createdAt: STAMP, updatedAt: STAMP };
	const lab = { id: "g2", name: "Lab", sortOrder: 1, createdAt: STAMP, updatedAt: STAMP };

	const ids = (store: ReturnType<typeof useHostsStore>): string[] => store.hosts.map((h) => h.id);
	const place = (store: ReturnType<typeof useHostsStore>, id: string) => {
		const host = store.hosts.find((h) => h.id === id);
		return { sortOrder: host?.sortOrder, hostGroupId: host?.hostGroupId ?? null };
	};

	describe("deleteHost", () => {
		it("hands back the hub's reason, and keeps the host", async () => {
			const store = load();
			await store.fetchHosts();
			answerOnce(409, {
				error: { code: "HOST_BUSY", message: "This host's agent is being stopped." },
			});

			expect(await store.deleteHost("pi")).toEqual({
				ok: false,
				status: 409,
				code: "HOST_BUSY",
				message: "This host's agent is being stopped.",
			});
			expect(ids(store)).toEqual(["local", "pi", "nas"]);
		});

		it("removes the host once the hub deleted it", async () => {
			const store = load();
			await store.fetchHosts();
			answerOnce(204, undefined);

			expect(await store.deleteHost("pi")).toEqual({ ok: true });
			expect(ids(store)).toEqual(["local", "nas"]);
		});

		it("throws when the hub does not answer, for the dialog to say so", async () => {
			const store = load();
			await store.fetchHosts();
			noAnswerOnce();

			await expect(store.deleteHost("pi")).rejects.toThrow("Failed to fetch");
			expect(ids(store)).toEqual(["local", "pi", "nas"]);
		});
	});

	describe("duplicateHost", () => {
		it("hands back the hub's reason, and adds nothing", async () => {
			const store = load();
			await store.fetchHosts();
			answerOnce(400, {
				error: { code: "VALIDATION_ERROR", message: "Host not found or cannot be duplicated" },
			});

			expect(await store.duplicateHost("pi")).toMatchObject({
				ok: false,
				message: "Host not found or cannot be duplicated",
			});
			expect(ids(store)).toEqual(["local", "pi", "nas"]);
		});

		it("hands back the copy and adds it", async () => {
			const store = load();
			await store.fetchHosts();
			answerOnce(201, hostRow("pi2", "Pi (copy)"));

			expect(await store.duplicateHost("pi")).toMatchObject({
				ok: true,
				host: { id: "pi2", label: "Pi (copy)" },
			});
			expect(ids(store)).toEqual(["local", "pi", "nas", "pi2"]);
		});
	});

	describe("moveHostToGroup", () => {
		it("hands back the hub's reason, and leaves the host where it was", async () => {
			const store = load();
			await store.fetchHosts();
			answerOnce(404, { error: { code: "NOT_FOUND", message: "Host not found" } });

			expect(await store.moveHostToGroup("pi", "g1")).toMatchObject({
				ok: false,
				message: "Host not found",
			});
			expect(place(store, "pi").hostGroupId).toBeNull();
		});

		it("moves the host once the hub stored it", async () => {
			const store = load();
			await store.fetchHosts();
			answerOnce(200, { ...hostRow("pi", "Pi"), host_group_id: "g1" });

			expect(await store.moveHostToGroup("pi", "g1")).toEqual({ ok: true });
			expect(place(store, "pi").hostGroupId).toBe("g1");
		});
	});

	describe("renameHostGroup and deleteHostGroup", () => {
		it("hand back the hub's reason, and keep the group as it was", async () => {
			const store = load();
			store.hostGroups = [{ ...prod }];
			answerOnce(409, {
				error: { code: "CONFLICT", message: "Host group with this name already exists" },
			});
			expect(await store.renameHostGroup("g1", "Lab")).toMatchObject({
				ok: false,
				code: "CONFLICT",
				message: "Host group with this name already exists",
			});
			expect(store.hostGroups).toEqual([prod]);

			answerOnce(404, { error: { code: "NOT_FOUND", message: "Host group not found" } });
			expect(await store.deleteHostGroup("g1")).toMatchObject({
				ok: false,
				message: "Host group not found",
			});
			expect(store.hostGroups).toEqual([prod]);
		});

		it("rename and delete once the hub did", async () => {
			const store = load();
			store.hostGroups = [{ ...prod }];
			answerOnce(200, { id: "g1", name: "Live" });
			expect(await store.renameHostGroup("g1", "Live")).toEqual({ ok: true });
			expect(store.hostGroups[0]?.name).toBe("Live");

			answerOnce(204, undefined);
			expect(await store.deleteHostGroup("g1")).toEqual({ ok: true });
			expect(store.hostGroups).toEqual([]);
		});

		it("throw when the hub does not answer", async () => {
			const store = load();
			store.hostGroups = [{ ...prod }];
			noAnswerOnce();
			await expect(store.renameHostGroup("g1", "Live")).rejects.toThrow("Failed to fetch");
			noAnswerOnce();
			await expect(store.deleteHostGroup("g1")).rejects.toThrow("Failed to fetch");
			expect(store.hostGroups).toEqual([prod]);
		});
	});

	describe("reorderHosts", () => {
		/** Ungrouped pi (0) and nas (1), to drag nas before pi. */
		async function loaded(): Promise<ReturnType<typeof useHostsStore>> {
			hostRows = [
				hostRow("local", "This machine", "local"),
				{ ...hostRow("pi", "Pi"), sort_order: 0 },
				{ ...hostRow("nas", "NAS"), sort_order: 1 },
			];
			const store = load();
			await store.fetchHosts();
			return store;
		}

		/** The hub's answer to the next request, held until the spec gives it. */
		function heldAnswer(): (res: Response) => void {
			let give: (res: Response) => void = () => {};
			fetchStub.mockImplementationOnce(() => new Promise<Response>((resolve) => (give = resolve)));
			return (res) => give(res);
		}

		it("shows the new order at once, and keeps it once the hub stored it", async () => {
			const store = await loaded();
			const give = heldAnswer();

			const answer = store.reorderHosts(null, ["nas", "pi"]);
			expect(place(store, "nas").sortOrder).toBe(0);
			expect(place(store, "pi").sortOrder).toBe(1);

			give(new Response(null, { status: 204 }));
			expect(await answer).toEqual({ ok: true });
			expect(place(store, "nas").sortOrder).toBe(0);
			expect(place(store, "pi").sortOrder).toBe(1);
		});

		it("takes back an order the hub refused, and hands back why", async () => {
			const store = await loaded();
			answerOnce(400, {
				error: { code: "VALIDATION_ERROR", message: "host_ids must be a non-empty array" },
			});

			expect(await store.reorderHosts("g1", ["nas", "pi"])).toMatchObject({
				ok: false,
				message: "host_ids must be a non-empty array",
			});
			expect(place(store, "pi")).toEqual({ sortOrder: 0, hostGroupId: null });
			expect(place(store, "nas")).toEqual({ sortOrder: 1, hostGroupId: null });
		});

		it("takes it back when the hub does not answer, and throws", async () => {
			const store = await loaded();
			noAnswerOnce();

			await expect(store.reorderHosts(null, ["nas", "pi"])).rejects.toThrow("Failed to fetch");
			expect(place(store, "pi").sortOrder).toBe(0);
			expect(place(store, "nas").sortOrder).toBe(1);
		});

		it("takes back only the place and group, keeping what changed meanwhile", async () => {
			const store = await loaded();
			const give = heldAnswer();

			const answer = store.reorderHosts(null, ["nas", "pi"]);
			const pi = store.hosts.find((h) => h.id === "pi");
			if (pi) store.replaceCachedHost({ ...pi, label: "Pi 5" });
			give(new Response(null, { status: 503 }));

			expect(await answer).toMatchObject({ ok: false, message: "The hub answered 503." });
			expect(store.hosts.find((h) => h.id === "pi")).toMatchObject({ label: "Pi 5", sortOrder: 0 });
		});
	});

	describe("reorderHostGroups", () => {
		it("takes back an order the hub refused, and hands back why", async () => {
			const store = load();
			store.hostGroups = [{ ...prod }, { ...lab }];
			answerOnce(400, {
				error: { code: "VALIDATION_ERROR", message: "group_ids must include every host group" },
			});

			expect(await store.reorderHostGroups(["g2", "g1"])).toMatchObject({
				ok: false,
				message: "group_ids must include every host group",
			});
			expect(store.hostGroups.map((g) => g.id)).toEqual(["g1", "g2"]);
		});

		it("takes it back when the hub does not answer, and throws", async () => {
			const store = load();
			store.hostGroups = [{ ...prod }, { ...lab }];
			noAnswerOnce();

			await expect(store.reorderHostGroups(["g2", "g1"])).rejects.toThrow("Failed to fetch");
			expect(store.hostGroups.map((g) => g.id)).toEqual(["g1", "g2"]);
		});

		it("keeps the new order once the hub stored it", async () => {
			const store = load();
			store.hostGroups = [{ ...prod }, { ...lab }];
			answerOnce(200, { ok: true });

			expect(await store.reorderHostGroups(["g2", "g1"])).toEqual({ ok: true });
			expect(store.hostGroups.map((g) => g.id)).toEqual(["g2", "g1"]);
		});
	});

	describe("fetchHostGroups", () => {
		const toasts = (): string[] => useToastStore().messages.map((m) => m.text);

		it("hands back the hub's reason", async () => {
			const store = load();
			answerOnce(500, { error: { code: "INTERNAL", message: "database is locked" } });

			expect(await store.fetchHostGroups()).toMatchObject({
				ok: false,
				status: 500,
				message: "database is locked",
			});
		});

		it("says in a toast why the rail's groups did not load, and still loads the hosts", async () => {
			const store = load();
			answerOnce(200, hostRows);
			answerOnce(500, { error: { code: "INTERNAL", message: "database is locked" } });

			await store.fetchHosts();

			expect(ids(store)).toEqual(["local", "pi", "nas"]);
			expect(toasts()).toEqual(["database is locked"]);
		});

		it("says so when the hub does not answer for the groups", async () => {
			const store = load();
			answerOnce(200, hostRows);
			noAnswerOnce();

			await store.fetchHosts();

			expect(ids(store)).toEqual(["local", "pi", "nas"]);
			expect(toasts()).toEqual(["Could not reach the hub: Failed to fetch"]);
		});

		it("says nothing when they load", async () => {
			const store = load();
			answerOnce(200, hostRows);
			answerOnce(200, [
				{ id: "g1", name: "Prod", sort_order: 0, created_at: STAMP, updated_at: STAMP },
			]);

			await store.fetchHosts();

			expect(store.hostGroups.map((g) => g.name)).toEqual(["Prod"]);
			expect(toasts()).toEqual([]);
		});

		it("loads them again for a host in a group this window does not know (#758)", async () => {
			const store = load();
			store.hostGroups = [prod];
			answerOnce(200, [{ ...hostRows[1], host_group_id: "g2" }]);
			answerOnce(200, [
				{ id: "g1", name: "Prod", sort_order: 0, created_at: STAMP, updated_at: STAMP },
				{ id: "g2", name: "Lab", sort_order: 1, created_at: STAMP, updated_at: STAMP },
			]);

			await store.fetchHosts();

			expect(store.hostGroups.map((g) => g.name)).toEqual(["Prod", "Lab"]);
		});
	});
});

describe("the hosts, not loaded (#758)", () => {
	it("says the hub's reason, and keeps the hosts loaded before", async () => {
		const store = load();
		await store.fetchHosts();
		answerOnce(500, { error: { code: "INTERNAL", message: "database is locked" } });

		await store.fetchHosts();

		expect(store.error).toBe("database is locked");
		expect(store.hosts.map((h) => h.id)).toEqual(["local", "pi", "nas"]);
		expect(store.loading).toBe(false);
	});

	it("says so when the hub does not answer", async () => {
		const store = load();
		noAnswerOnce();

		await store.fetchHosts();

		expect(store.error).toBe("Could not reach the hub: Failed to fetch");
	});

	it("keeps saying it while a retry is under way, and clears it once they load", async () => {
		const store = load();
		answerOnce(502, undefined);
		await store.fetchHosts();
		expect(store.error).toBe("The hub answered 502.");

		const retry = store.fetchHosts();
		expect(store.loading).toBe(true);
		expect(store.error).toBe("The hub answered 502.");
		await retry;

		expect(store.error).toBeNull();
		expect(store.hosts.map((h) => h.id)).toEqual(["local", "pi", "nas"]);
	});
});

// ─── Changed elsewhere (#783) ────────────────────────────────────────────────
//
// A host or a group created, edited or deleted from another window appeared
// here only after a reload. The hub now says so, and the store reads the lists
// again: once for a burst, keeping what the user holds.

describe("the hosts, changed elsewhere (#783)", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	/** What the store read from the hub after its first `mark` requests: GETs only, by path. */
	function readsSince(mark: number): string[] {
		return fetchStub.mock.calls
			.slice(mark)
			.filter(([, init]) => (init?.method ?? "GET") === "GET")
			.map(([url]) => String(url).replace(/^.*?(\/api\/)/, "$1"));
	}

	/** The next request waits until the test answers it. */
	function holdNext(): (status: number, body: unknown) => void {
		let answer: (response: Response) => void = () => {};
		fetchStub.mockImplementationOnce(
			() =>
				new Promise<Response>((resolve) => {
					answer = resolve;
				}),
		);
		return (status, body) =>
			answer(
				new Response(body === undefined ? null : JSON.stringify(body), {
					status,
					headers: { "Content-Type": "application/json" },
				}),
			);
	}

	it("shows the list as the hub now has it, and keeps the host selected", async () => {
		const store = load();
		await store.fetchHosts();
		store.selectHost("pi");
		hostRows = [...hostRows, hostRow("web", "web")];
		const mark = fetchStub.mock.calls.length;

		store.hubChanged("hosts");
		await vi.advanceTimersByTimeAsync(HOSTS_CHANGED_READ_DELAY_MS - 1);
		expect(readsSince(mark)).toEqual([]);
		await vi.advanceTimersByTimeAsync(1);

		expect(readsSince(mark)).toContain("/api/hosts");
		expect(store.hosts.map((h) => h.id)).toEqual(["local", "pi", "nas", "web"]);
		expect(store.selectedHostId).toBe("pi");
	});

	it("moves to the first host when the one selected was deleted elsewhere", async () => {
		const store = load();
		await store.fetchHosts();
		store.selectHost("nas");
		hostRows = hostRows.filter((row) => row.id !== "nas");

		store.hubChanged("hosts");
		await vi.advanceTimersByTimeAsync(HOSTS_CHANGED_READ_DELAY_MS);

		expect(store.hosts.map((h) => h.id)).toEqual(["local", "pi"]);
		expect(store.selectedHostId).toBe("local");
	});

	it("reads a burst of news once", async () => {
		const store = load();
		await store.fetchHosts();
		const mark = fetchStub.mock.calls.length;

		for (let i = 0; i < 5; i++) {
			store.hubChanged("hosts");
			await vi.advanceTimersByTimeAsync(20);
		}
		await vi.advanceTimersByTimeAsync(HOSTS_CHANGED_READ_DELAY_MS * 2);

		expect(readsSince(mark).filter((path) => path === "/api/hosts")).toHaveLength(1);
	});

	it("reads only the groups when only they changed, and the groups first when both did", async () => {
		const store = load();
		await store.fetchHosts();
		let mark = fetchStub.mock.calls.length;

		store.hubChanged("groups");
		await vi.advanceTimersByTimeAsync(HOSTS_CHANGED_READ_DELAY_MS);
		expect(readsSince(mark)).toEqual(["/api/host-groups"]);

		mark = fetchStub.mock.calls.length;
		store.hubChanged("both");
		await vi.advanceTimersByTimeAsync(HOSTS_CHANGED_READ_DELAY_MS);
		expect(readsSince(mark).slice(0, 2)).toEqual(["/api/host-groups", "/api/hosts"]);
	});

	it("shows no list read while this window's own write went through, and reads again after it", async () => {
		const store = load();
		await store.fetchHosts();
		const mark = fetchStub.mock.calls.length;

		// News arrives; its read leaves, and is held.
		const answerRead = holdNext();
		store.hubChanged("hosts");
		await vi.advanceTimersByTimeAsync(HOSTS_CHANGED_READ_DELAY_MS);
		expect(readsSince(mark)).toEqual(["/api/hosts"]);

		// Meanwhile this window drags NAS first, and the hub takes it.
		const places = (): Record<string, number> =>
			Object.fromEntries(store.hosts.map((h) => [h.id, h.sortOrder]));
		const dragged = { nas: 0, local: 1, pi: 2 };
		const before = hostRows;
		answerOnce(204, undefined);
		expect(await store.reorderHosts(null, ["nas", "local", "pi"])).toEqual({ ok: true });
		expect(places()).toEqual(dragged);

		// The read answers with the list from before the drag: not shown.
		answerRead(200, before);
		await vi.advanceTimersByTimeAsync(0);
		expect(places()).toEqual(dragged);

		// It is read again: the hub's list now has the drag, and a host another
		// window added meanwhile.
		hostRows = [
			...before.map((row) => ({ ...row, sort_order: dragged[row.id as keyof typeof dragged] })),
			{ ...hostRow("web", "web"), sort_order: 3 },
		];
		await vi.advanceTimersByTimeAsync(HOSTS_CHANGED_READ_DELAY_MS);
		expect(readsSince(mark).filter((path) => path === "/api/hosts")).toHaveLength(2);
		expect(places()).toEqual({ ...dragged, web: 3 });
	});

	it("waits for a write of this window under way, whose own news follows it", async () => {
		const store = load();
		await store.fetchHosts();
		const answerWrite = holdNext();
		const write = store.deleteHost("nas");
		const mark = fetchStub.mock.calls.length;

		store.hubChanged("hosts");
		await vi.advanceTimersByTimeAsync(HOSTS_CHANGED_READ_DELAY_MS * 3);
		expect(readsSince(mark)).toEqual([]);

		hostRows = hostRows.filter((row) => row.id !== "nas");
		answerWrite(204, undefined);
		expect(await write).toEqual({ ok: true });
		await vi.advanceTimersByTimeAsync(HOSTS_CHANGED_READ_DELAY_MS);

		expect(readsSince(mark)).toContain("/api/hosts");
		expect(store.hosts.map((h) => h.id)).toEqual(["local", "pi"]);
	});
});
