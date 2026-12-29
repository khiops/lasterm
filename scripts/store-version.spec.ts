import { describe, expect, it, vi } from "vitest";
import { publishStoreVersion } from "./store-version.ts";

const MAIN = "a".repeat(40);
const HEAD = "b".repeat(40);
const NOW = "2026-12-11T11:50:00Z";

function availability(actions: string[], platforms = ["Windows.Desktop", "Windows.8828080"]) {
	return {
		Actions: actions,
		Conditions: {
			ClientConditions: { AllowedPlatforms: platforms.map((PlatformName) => ({ PlatformName })) },
		},
	};
}

const LICENSE = availability(["License", "Details"]);
const PUBLIC = ["Details", "Fulfill", "Purchase", "Browse", "Curate", "Redeem"];

/** The fields read from the catalog, in the shape it answers for a public product. */
function catalogProduct(fullName = "O2CSI.Lasterm_0.28.0.0_x64__sx7tynvv0nmw4") {
	const sku = (SkuType: string, availabilities: ReturnType<typeof availability>[]) => ({
		Sku: { SkuType, Properties: { Packages: [{ PackageFullName: fullName }] } },
		Availabilities: availabilities,
	});
	return {
		ProductId: "9P82QRJ6VDWL",
		Properties: { PackageFamilyName: "O2CSI.Lasterm_sx7tynvv0nmw4" },
		DisplaySkuAvailabilities: [
			sku("full", [availability(PUBLIC), LICENSE]),
			sku("trial", [availability(["Details", "License", "Fulfill"]), LICENSE]),
		],
	};
}

function fixture(product = catalogProduct()) {
	const writes: { query: string; variables: { input: Record<string, unknown> } }[] = [];
	const behavior = {
		catalog: () => Response.json({ Product: product }),
		haveBranch: false,
		saved: null as { version: string | null; checkedAt: string } | null,
		failCommit: false,
	};
	const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(String(input));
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
		expect(url.origin + url.pathname).toBe(
			"https://displaycatalog.mp.microsoft.com/v7.0/products/9P82QRJ6VDWL",
		);
		expect(new Headers(init?.headers).has("Authorization")).toBe(false);
		return behavior.catalog();
	});
	return {
		behavior,
		writes,
		run: () =>
			publishStoreVersion(
				{ githubToken: "test-github-token", mainSha: MAIN },
				fetcher,
				() => new Date(NOW),
			),
	};
}

function contents(input: Record<string, unknown>) {
	const changes = input.fileChanges as { additions: { path: string; contents: string }[] };
	expect(changes.additions.map((addition) => addition.path)).toEqual(["store-version.json"]);
	return JSON.parse(Buffer.from(changes.additions[0]!.contents, "base64").toString("utf8"));
}

describe("publishing the Store manifest", () => {
	it("publishes the version the public catalog offers, creating the branch first", async () => {
		const f = fixture();
		expect(await f.run()).toBe("published");
		expect(f.writes[0]?.variables.input).toMatchObject({
			name: "refs/heads/store-publication",
			oid: MAIN,
		});
		const commit = f.writes[1]!.variables.input;
		expect(commit.expectedHeadOid).toBe(MAIN);
		expect(contents(commit)).toEqual({ version: "0.28.0", checkedAt: NOW });
	});

	it.each([
		["withdrawn from sale", availability(["Details", "Fulfill", "Redeem"])],
		["shown but no longer on offer", availability(["License", "Browse", "Details"])],
		["hidden from the Store", availability(["Details", "Fulfill", "Purchase", "Redeem"])],
		["offered on another platform only", availability(PUBLIC, ["Windows.Xbox"])],
	])("publishes a withdrawal when the product is %s", async (_case, offer) => {
		const product = catalogProduct();
		product.DisplaySkuAvailabilities[0]!.Availabilities = [offer, LICENSE];
		const f = fixture(product);
		f.behavior.haveBranch = true;
		f.behavior.saved = { version: "0.28.0", checkedAt: "2026-12-11T11:49:00Z" };
		expect(await f.run()).toBe("published");
		expect(f.writes).toHaveLength(1);
		expect(contents(f.writes[0]!.variables.input)).toEqual({ version: null, checkedAt: NOW });
	});

	it.each<[string, (product: ReturnType<typeof catalogProduct>) => void]>([
		[
			"another product",
			(p) => {
				p.ProductId = "9N0DX20HK701";
			},
		],
		[
			"another package family",
			(p) => {
				p.Properties.PackageFamilyName = "O2CSI.Lasterm_8wekyb3d8bbwe";
			},
		],
		[
			"no full product",
			(p) => {
				p.DisplaySkuAvailabilities.shift();
			},
		],
		[
			"two full products",
			(p) => {
				p.DisplaySkuAvailabilities.push(p.DisplaySkuAvailabilities[0]!);
			},
		],
		[
			"no availability",
			(p) => {
				p.DisplaySkuAvailabilities[0]!.Availabilities = [];
			},
		],
		[
			"no package",
			(p) => {
				p.DisplaySkuAvailabilities[0]!.Sku.Properties.Packages = [];
			},
		],
		[
			"two packages",
			(p) => {
				p.DisplaySkuAvailabilities[0]!.Sku.Properties.Packages.push({
					PackageFullName: "O2CSI.Lasterm_0.27.3.0_x64__sx7tynvv0nmw4",
				});
			},
		],
	])("keeps the previous manifest when the catalog answers %s", async (_case, change) => {
		const product = catalogProduct();
		change(product);
		const f = fixture(product);
		await expect(f.run()).rejects.toThrow("The Store catalog");
		expect(f.writes).toEqual([]);
	});

	it.each([
		"O2CSI.Lasterm_0.28.0.0_arm64__sx7tynvv0nmw4",
		"O2CSI.Lasterm_0.28.0.0_x64__8wekyb3d8bbwe",
		"O2CSI.Lasterm_0.28.0.1_x64__sx7tynvv0nmw4",
		"O2CSI.Lasterm_0.65536.0.0_x64__sx7tynvv0nmw4",
	])("keeps the previous manifest for the package %s", async (fullName) => {
		const f = fixture(catalogProduct(fullName));
		await expect(f.run()).rejects.toThrow("no unambiguous production x64 package");
		expect(f.writes).toEqual([]);
	});

	it("keeps the previous manifest when the catalog cannot answer", async () => {
		const f = fixture();
		f.behavior.catalog = () => Response.json({ code: "NotFound" }, { status: 404 });
		await expect(f.run()).rejects.toThrow("Store catalog: HTTP 404");
		expect(f.writes).toEqual([]);
	});

	it("recovers a branch created before a failed write", async () => {
		const f = fixture();
		f.behavior.failCommit = true;
		await expect(f.run()).rejects.toThrow("GitHub refused");
		expect(f.writes).toHaveLength(2);
		f.behavior.failCommit = false;
		expect(await f.run()).toBe("published");
		expect(f.writes).toHaveLength(3);
		const commit = f.writes[2]!.variables.input;
		expect(commit.expectedHeadOid).toBe(HEAD);
		expect(contents(commit)).toEqual({ version: "0.28.0", checkedAt: NOW });
	});

	it("skips a match under 12 hours old, renews an older one and accepts a rollback", async () => {
		const f = fixture();
		f.behavior.haveBranch = true;
		f.behavior.saved = { version: "0.28.0", checkedAt: "2026-12-10T23:50:01Z" };
		expect(await f.run()).toBe("unchanged");
		expect(f.writes).toEqual([]);
		f.behavior.saved.checkedAt = "2026-12-10T23:50:00Z";
		expect(await f.run()).toBe("published");
		expect(contents(f.writes[0]!.variables.input)).toEqual({ version: "0.28.0", checkedAt: NOW });
		f.behavior.saved = { version: "0.29.0", checkedAt: "2026-12-11T11:45:00Z" };
		expect(await f.run()).toBe("published");
		expect(contents(f.writes[1]!.variables.input)).toEqual({ version: "0.28.0", checkedAt: NOW });
	});
});
