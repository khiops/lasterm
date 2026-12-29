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

const LICENSE = availability(["License", "Browse", "Details"]);
const PUBLIC = ["Details", "Fulfill", "Purchase", "Browse", "Curate", "Redeem"];

/** The fields read from the catalog, in the shape it answers for a public product. */
function catalogProduct(fullName = "O2CSI.Lasterm_0.28.0.0_x64__sx7tynvv0nmw4") {
	const sku = (
		SkuType: string,
		PackageFullName: string,
		availabilities: ReturnType<typeof availability>[],
	) => ({
		Sku: { SkuType, Properties: { Packages: [{ PackageFullName }] } },
		Availabilities: availabilities,
	});
	return {
		ProductId: "9P82QRJ6VDWL",
		Properties: { PackageFamilyName: "O2CSI.Lasterm_sx7tynvv0nmw4" },
		DisplaySkuAvailabilities: [
			// Never read, whatever its place and its content.
			sku("trial", "O2CSI.Lasterm_0.1.0.0_x64__sx7tynvv0nmw4", [availability(PUBLIC)]),
			sku("full", fullName, [
				LICENSE,
				availability(PUBLIC, ["Windows.8828080", "Windows.Desktop"]),
			]),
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
		expect(url.href).toBe(
			"https://displaycatalog.mp.microsoft.com/v7.0/products/9P82QRJ6VDWL?market=US&languages=en-US",
		);
		expect(init?.method ?? "GET").toBe("GET");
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
		expect(commit.branch).toEqual({
			repositoryNameWithOwner: "khiops/lasterm",
			branchName: "store-publication",
		});
		expect(contents(commit)).toEqual({ version: "0.28.0", checkedAt: NOW });
	});

	it.each([
		["withdrawn from sale", availability(["Details", "Fulfill", "Redeem"])],
		["shown but no longer on offer", availability(["License", "Browse", "Details"])],
		["hidden from the Store", availability(["Details", "Fulfill", "Purchase", "Redeem"])],
		["offered on another platform only", availability(PUBLIC, ["Windows.Xbox"])],
	])("publishes a withdrawal when the product is %s", async (_case, offer) => {
		const product = catalogProduct();
		product.DisplaySkuAvailabilities[1]!.Availabilities = [offer, LICENSE];
		const f = fixture(product);
		f.behavior.haveBranch = true;
		f.behavior.saved = { version: "0.28.0", checkedAt: "2026-12-11T11:49:00Z" };
		expect(await f.run()).toBe("published");
		expect(f.writes).toHaveLength(1);
		expect(contents(f.writes[0]!.variables.input)).toEqual({ version: null, checkedAt: NOW });
		f.behavior.saved = { version: null, checkedAt: "2026-12-11T11:49:00Z" };
		expect(await f.run()).toBe("unchanged");
		expect(f.writes).toHaveLength(1);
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
				p.DisplaySkuAvailabilities.pop();
			},
		],
		[
			"two full products",
			(p) => {
				p.DisplaySkuAvailabilities.push(p.DisplaySkuAvailabilities[1]!);
			},
		],
		[
			"no availability",
			(p) => {
				p.DisplaySkuAvailabilities[1]!.Availabilities = [];
			},
		],
		[
			"an offer without its actions",
			(p) => {
				Reflect.deleteProperty(p.DisplaySkuAvailabilities[1]!.Availabilities[1]!, "Actions");
			},
		],
		[
			"an offer without its platforms",
			(p) => {
				Reflect.deleteProperty(p.DisplaySkuAvailabilities[1]!.Availabilities[1]!, "Conditions");
			},
		],
		[
			"an offer with no action",
			(p) => {
				p.DisplaySkuAvailabilities[1]!.Availabilities[1] = availability([]);
			},
		],
		[
			"an offer with a blank action",
			(p) => {
				p.DisplaySkuAvailabilities[1]!.Availabilities[1] = availability([" "]);
			},
		],
		[
			"an offer for no platform",
			(p) => {
				p.DisplaySkuAvailabilities[1]!.Availabilities[1] = availability(PUBLIC, []);
			},
		],
		[
			"an offer for a platform without a name",
			(p) => {
				Reflect.deleteProperty(
					p.DisplaySkuAvailabilities[1]!.Availabilities[1]!.Conditions.ClientConditions
						.AllowedPlatforms[1]!,
					"PlatformName",
				);
			},
		],
		[
			"no package",
			(p) => {
				p.DisplaySkuAvailabilities[1]!.Sku.Properties.Packages = [];
			},
		],
		[
			"two packages",
			(p) => {
				p.DisplaySkuAvailabilities[1]!.Sku.Properties.Packages.push({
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
		f.behavior.catalog = () => Response.json({});
		await expect(f.run()).rejects.toThrow("The Store catalog did not identify Lasterm");
		expect(f.writes).toEqual([]);
	});

	it("publishes the version named by the package", async () => {
		const f = fixture(catalogProduct("O2CSI.Lasterm_1.4.10.0_x64__sx7tynvv0nmw4"));
		expect(await f.run()).toBe("published");
		expect(contents(f.writes[1]!.variables.input)).toEqual({ version: "1.4.10", checkedAt: NOW });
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
