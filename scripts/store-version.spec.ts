import { describe, expect, it, vi } from "vitest";
import { publishStoreVersion } from "./store-version.ts";

const MAIN = "a".repeat(40);
const HEAD = "b".repeat(40);
const ID = "1152921505702676817";
const NOW = "2026-12-11T11:50:00Z";
const partnerCenterApp = {
	id: "9P82QRJ6VDWL",
	packageIdentityName: "O2CSI.Lasterm",
	publisherName: "CN=3DB35F84-A90B-410A-8375-06E93C7AB6C4",
};
const options = {
	product: "9P82QRJ6VDWL",
	tenant: "12345678-1234-1234-1234-123456789abc",
	client: "test-client",
	secret: "test-secret",
	githubToken: "test-github-token",
	mainSha: MAIN,
};

function fixture(
	packageRollout: { isPackageRollout?: boolean; packageRolloutStatus?: string } | null = {
		isPackageRollout: false,
		packageRolloutStatus: "PackageRolloutNotStarted",
	},
	identity: {
		id: string;
		packageFamilyName?: string | null;
		packageIdentityName?: string;
		publisherName?: string | null;
	} = { id: options.product, packageFamilyName: "O2CSI.Lasterm_sx7tynvv0nmw4" },
) {
	const app = {
		...identity,
		lastPublishedApplicationSubmission: { id: ID },
	};
	const pack = {
		fileName: "Lasterm_0.28.0.0_x64.msix",
		fileStatus: "Uploaded",
		architecture: "X64",
		version: "0.28.0.13",
	};
	const detail = {
		id: ID,
		status: "Published",
		visibility: "Public",
		applicationPackages: [pack],
		packageDeliveryOptions: packageRollout === null ? {} : { packageRollout },
	};
	const calls: { path: string; method: string }[] = [];
	const writes: { query: string; variables: { input: Record<string, unknown> } }[] = [];
	const behavior = {
		status: "Published",
		haveBranch: false,
		saved: null as { version: string | null; checkedAt: string } | null,
		movePointer: false,
		failCommit: false,
	};
	const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(String(input));
		if (url.hostname === "login.microsoftonline.com")
			return Response.json({ access_token: "store-token" });
		if (url.hostname === "api.github.com") {
			const query = JSON.parse(String(init?.body)) as (typeof writes)[number];
			if (query.query.includes("mutation")) {
				writes.push(query);
				if (query.query.includes("CreateRef")) behavior.haveBranch = true;
				if (query.query.includes("CreateCommit") && behavior.failCommit) {
					return Response.json({ errors: [{ message: "ref changed" }] });
				}
				return Response.json({ data: {} });
			}
			return Response.json({
				data: {
					repository: {
						id: "repo-id",
						ref: behavior.haveBranch
							? {
									target: {
										oid: HEAD,
										file: behavior.saved
											? { type: "blob", object: { text: JSON.stringify(behavior.saved) } }
											: null,
									},
								}
							: null,
					},
				},
			});
		}
		expect(url.hostname).toBe("manage.devcenter.microsoft.com");
		calls.push({ path: url.pathname, method: init?.method ?? "GET" });
		if (url.pathname.endsWith("/status")) return Response.json({ status: behavior.status });
		if (url.pathname.endsWith(`/submissions/${ID}`)) {
			if (behavior.movePointer) app.lastPublishedApplicationSubmission.id = "1234";
			return Response.json(detail);
		}
		expect(url.pathname).toBe(`/v1.0/my/applications/${options.product}`);
		return Response.json(app);
	});
	return {
		behavior,
		detail,
		pack,
		calls,
		writes,
		run: () => publishStoreVersion(options, fetcher, () => new Date(NOW)),
	};
}

function contents(input: Record<string, unknown>) {
	const changes = input.fileChanges as { additions: { path: string; contents: string }[] };
	expect(changes.additions.map((addition) => addition.path)).toEqual(["store-version.json"]);
	return JSON.parse(Buffer.from(changes.additions[0]!.contents, "base64").toString("utf8"));
}

describe("publishing the Store manifest", () => {
	it("confirms the exact package using read-only Store calls before bootstrapping", async () => {
		const f = fixture();
		expect(await f.run()).toBe("published");
		expect(f.calls.map(({ method }) => method)).toEqual(["GET", "GET", "GET", "GET"]);
		expect(f.calls.filter(({ path }) => path.endsWith(`/${ID}/status`))).toHaveLength(1);
		expect(f.writes[0]?.variables.input).toMatchObject({
			name: "refs/heads/store-publication",
			oid: MAIN,
		});
		const commit = f.writes[1]!.variables.input;
		expect(commit.expectedHeadOid).toBe(MAIN);
		expect(contents(commit)).toEqual({ version: "0.28.0", checkedAt: NOW });
	});

	it("confirms the production app from its package name and publisher when the family is missing", async () => {
		const f = fixture(undefined, partnerCenterApp);
		f.pack.architecture = "x64";
		f.pack.version = "0.28.0.0";
		expect(await f.run()).toBe("published");
		expect(contents(f.writes[1]!.variables.input)).toEqual({ version: "0.28.0", checkedAt: NOW });
	});

	it.each([
		["wrong product", { id: "9NBLGGH4R315" }],
		["wrong package name", { packageIdentityName: "Other.Package" }],
		["wrong publisher", { publisherName: "CN=Other Publisher" }],
		["missing publisher", { publisherName: null }],
		["conflicting family", { packageFamilyName: "O2CSI.Lasterm_8wekyb3d8bbwe" }],
	] as const)(
		"refuses an application with a %s before reading its submission",
		async (_case, identity) => {
			const f = fixture(undefined, { ...partnerCenterApp, ...identity });
			await expect(f.run()).rejects.toThrow(
				"Partner Center did not identify a published Lasterm submission",
			);
			expect(f.calls).toEqual([{ method: "GET", path: "/v1.0/my/applications/9P82QRJ6VDWL" }]);
			expect(f.writes).toEqual([]);
		},
	);

	it.each([
		"not published",
		"wrong architecture",
		"wrong version",
		"moved pointer",
		"ambiguous package",
	] as const)("does not write for %s", async (kind) => {
		const f = fixture();
		if (kind === "not published") f.behavior.status = "Release";
		if (kind === "wrong architecture") f.pack.architecture = "ARM64";
		if (kind === "wrong version") f.pack.version = "0.29.0.0";
		if (kind === "moved pointer") f.behavior.movePointer = true;
		if (kind === "ambiguous package") f.detail.applicationPackages.push({ ...f.pack });
		await expect(f.run()).rejects.toThrow();
		expect(f.writes).toEqual([]);
	});

	it("recovers a branch created before a failed write and publishes a verified withdrawal", async () => {
		const f = fixture();
		f.detail.visibility = "Private";
		f.behavior.failCommit = true;
		await expect(f.run()).rejects.toThrow("GitHub refused");
		expect(f.writes).toHaveLength(2);
		f.behavior.failCommit = false;
		expect(await f.run()).toBe("published");
		expect(f.writes).toHaveLength(3);
		const commit = f.writes[2]!.variables.input;
		expect(commit.expectedHeadOid).toBe(HEAD);
		expect(contents(commit)).toEqual({ version: null, checkedAt: NOW });
	});

	it("withdraws a public version when Partner Center has stopped its rollout", async () => {
		const f = fixture({ isPackageRollout: true, packageRolloutStatus: "PackageRolloutStopped" });
		f.behavior.haveBranch = true;
		f.behavior.saved = { version: "0.28.0", checkedAt: "2026-12-11T11:49:00Z" };
		expect(await f.run()).toBe("published");
		expect(f.writes).toHaveLength(1);
		expect(contents(f.writes[0]!.variables.input)).toEqual({ version: null, checkedAt: NOW });
	});

	it.each(["PackageRolloutInProgress", "PackageRolloutComplete"])(
		"publishes a public version with rollout status %s",
		async (status) => {
			const f = fixture({
				isPackageRollout: true,
				packageRolloutStatus: status,
			});
			expect(await f.run()).toBe("published");
			expect(contents(f.writes[1]!.variables.input)).toEqual({ version: "0.28.0", checkedAt: NOW });
		},
	);

	it("publishes a public submission without rollout metadata", async () => {
		const f = fixture(null);
		expect(await f.run()).toBe("published");
		expect(contents(f.writes[1]!.variables.input)).toEqual({ version: "0.28.0", checkedAt: NOW });
	});

	it.each([
		[
			"has not started",
			{ isPackageRollout: true, packageRolloutStatus: "PackageRolloutNotStarted" },
		],
		["has an unknown status", { isPackageRollout: true, packageRolloutStatus: "Unknown" }],
		["has no activation flag", { packageRolloutStatus: "PackageRolloutNotStarted" }],
		["has no status", { isPackageRollout: true }],
		[
			"is disabled with an unknown status",
			{ isPackageRollout: false, packageRolloutStatus: "Unknown" },
		],
	] as const)("keeps the previous manifest when the rollout %s", async (_case, rollout) => {
		const f = fixture(rollout);
		f.behavior.haveBranch = true;
		f.behavior.saved = { version: "0.27.3", checkedAt: "2026-12-11T11:49:00Z" };
		await expect(f.run()).rejects.toThrow("no confirmed active package rollout");
		expect(f.writes).toEqual([]);
	});

	it("skips a recent match, renews an old match and accepts a confirmed rollback", async () => {
		const f = fixture();
		f.behavior.haveBranch = true;
		f.behavior.saved = { version: "0.28.0", checkedAt: "2026-12-11T11:45:00Z" };
		expect(await f.run()).toBe("unchanged");
		expect(f.writes).toEqual([]);
		f.behavior.saved.checkedAt = "2026-12-10T11:45:00Z";
		expect(await f.run()).toBe("published");
		expect(contents(f.writes[0]!.variables.input)).toEqual({ version: "0.28.0", checkedAt: NOW });
		f.behavior.saved = { version: "0.29.0", checkedAt: "2026-12-11T11:45:00Z" };
		expect(await f.run()).toBe("published");
		expect(contents(f.writes[1]!.variables.input)).toEqual({ version: "0.28.0", checkedAt: NOW });
	});
});
