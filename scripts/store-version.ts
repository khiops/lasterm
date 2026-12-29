import { fileURLToPath } from "node:url";

const REPO = "khiops/lasterm";
const BRANCH = "store-publication";
const FILE = "store-version.json";
const PRODUCT = "9P82QRJ6VDWL";
const FAMILY = "O2CSI.Lasterm_sx7tynvv0nmw4";
// Public, no sign-in. It is read for the United States, and every client gets that answer.
const CATALOG = `https://displaycatalog.mp.microsoft.com/v7.0/products/${PRODUCT}?market=US&languages=en-US`;
// The desktop drops a manifest once it is 48 hours old. Renewing one from 12 hours on
// leaves the 6-hour schedule room for late or missed runs.
const RENEW_AFTER = 12 * 3_600_000;

interface Manifest {
	version: string | null;
	checkedAt: string;
}

function isVersion(value: unknown): value is string {
	return (
		typeof value === "string" &&
		/^(0|[1-9]\d{0,4})(\.(0|[1-9]\d{0,4})){2}$/.test(value) &&
		value.split(".").every((part) => Number(part) <= 65535)
	);
}

function isDate(value: unknown): value is string {
	return (
		typeof value === "string" &&
		/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value) &&
		Number.isFinite(Date.parse(value)) &&
		new Date(value).toISOString().replace(".000Z", "Z") === value
	);
}

type CatalogSku = {
	Sku?: { SkuType?: string; Properties?: { Packages?: { PackageFullName?: string }[] } };
	Availabilities?: {
		Actions?: string[];
		Conditions?: { ClientConditions?: { AllowedPlatforms?: { PlatformName?: string }[] } };
	}[];
};
type CatalogProduct = {
	ProductId?: string;
	Properties?: { PackageFamilyName?: string };
	DisplaySkuAvailabilities?: CatalogSku[];
};

function isWords(value: unknown): value is string[] {
	return (
		Array.isArray(value) &&
		value.length > 0 &&
		value.every((word) => typeof word === "string" && word.trim() !== "")
	);
}

function publicVersion(product: CatalogProduct | undefined): string | null {
	if (product?.ProductId !== PRODUCT || product.Properties?.PackageFamilyName !== FAMILY) {
		throw new Error("The Store catalog did not identify Lasterm.");
	}
	const [full, ...others] = (product.DisplaySkuAvailabilities ?? []).filter(
		(entry) => entry.Sku?.SkuType === "full",
	);
	if (!full?.Availabilities?.length || others.length > 0) {
		throw new Error("The Store catalog does not say how Lasterm is offered.");
	}
	const offers = full.Availabilities.map(({ Actions, Conditions }) => {
		const platforms = Conditions?.ClientConditions?.AllowedPlatforms?.map(
			(platform) => platform.PlatformName,
		);
		if (!isWords(Actions) || !isWords(platforms)) {
			throw new Error("The Store catalog does not say how Lasterm is offered.");
		}
		return { actions: Actions, platforms };
	});
	// A withdrawn product stays in the catalog without Purchase, a hidden one without Browse.
	const offered = offers.some(
		({ actions, platforms }) =>
			actions.includes("Purchase") &&
			actions.includes("Browse") &&
			platforms.includes("Windows.Desktop"),
	);
	if (!offered) return null;
	const packages = full.Sku?.Properties?.Packages ?? [];
	const version = /^O2CSI\.Lasterm_(.+)\.0_x64__sx7tynvv0nmw4$/.exec(
		packages[0]?.PackageFullName ?? "",
	)?.[1];
	if (packages.length !== 1 || !isVersion(version)) {
		throw new Error("The Store catalog has no unambiguous production x64 package.");
	}
	return version;
}

async function observeStore(fetcher: typeof fetch, now: () => Date): Promise<Manifest> {
	const response = await fetcher(CATALOG, {
		redirect: "error",
		signal: AbortSignal.timeout(20_000),
	});
	if (!response.ok) throw new Error(`Store catalog: HTTP ${response.status}.`);
	const { Product } = (await response.json()) as { Product?: CatalogProduct };
	return {
		version: publicVersion(Product),
		checkedAt: now()
			.toISOString()
			.replace(/\.\d{3}Z$/, "Z"),
	};
}

type Ref = { target: { oid: string; file: { type: string; object: { text: string } } | null } };

export async function publishStoreVersion(
	options: { githubToken: string; mainSha: string },
	fetcher = fetch,
	now = () => new Date(),
): Promise<"published" | "unchanged"> {
	if (!/^[a-f0-9]{40}$/.test(options.mainSha) || !options.githubToken) {
		throw new Error("The publisher requires the workflow commit and GitHub token.");
	}
	async function graphql<T>(query: string, variables?: Record<string, unknown>): Promise<T> {
		const response = await fetcher("https://api.github.com/graphql", {
			method: "POST",
			redirect: "error",
			signal: AbortSignal.timeout(20_000),
			headers: {
				Authorization: `Bearer ${options.githubToken}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ query, variables }),
		});
		if (!response.ok) throw new Error(`GitHub publication: HTTP ${response.status}.`);
		const result = (await response.json()) as { data?: T; errors?: unknown[] };
		if (result.errors?.length || !result.data) {
			throw new Error("GitHub refused the Store publication operation.");
		}
		return result.data;
	}
	const result = await graphql<{ repository: { id: string; ref: Ref | null } }>(`
		query {
			repository(owner: "khiops", name: "lasterm") {
				id
				ref(qualifiedName: "refs/heads/${BRANCH}") {
					target { oid ... on Commit { file: file(path: "${FILE}") { type object { ... on Blob { text } } } } }
				}
			}
		}
	`);
	const { id: repositoryId, ref } = result.repository;
	const target = ref?.target;
	const candidate = await observeStore(fetcher, now);
	if (target?.file) {
		if (target.file.type !== "blob" || typeof target.file.object?.text !== "string") {
			throw new Error("The existing Store manifest is not a text file.");
		}
		const saved = JSON.parse(target.file.object.text) as Manifest | null;
		if (
			!saved ||
			!(saved.version === null || isVersion(saved.version)) ||
			!isDate(saved.checkedAt)
		) {
			throw new Error("The existing Store manifest is invalid.");
		}
		const elapsed = Date.parse(candidate.checkedAt) - Date.parse(saved.checkedAt);
		if (elapsed <= 0 || (saved.version === candidate.version && elapsed < RENEW_AFTER)) {
			return "unchanged";
		}
	}
	if (ref === null) {
		await graphql(
			`mutation ($input: CreateRefInput!) { createRef(input: $input) { ref { name } } }`,
			{ input: { repositoryId, name: `refs/heads/${BRANCH}`, oid: options.mainSha } },
		);
	}
	await graphql(
		`mutation ($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid } } }`,
		{
			input: {
				branch: { repositoryNameWithOwner: REPO, branchName: BRANCH },
				expectedHeadOid: target?.oid ?? options.mainSha,
				message: {
					headline: "Publish the latest observed Microsoft Store version",
					body: "Signed-off-by: github-actions[bot] <41898282+github-actions[bot]@users.noreply.github.com>",
				},
				fileChanges: {
					additions: [
						{
							path: FILE,
							contents: Buffer.from(`${JSON.stringify(candidate)}\n`).toString("base64"),
						},
					],
				},
			},
		},
	);
	return "published";
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const env = process.env;
	publishStoreVersion({
		githubToken: env.GH_TOKEN ?? "",
		mainSha: env.GITHUB_SHA ?? "",
	})
		.then((outcome) => console.log(`Store version manifest: ${outcome}`))
		.catch((error: unknown) => {
			console.error(error instanceof Error ? error.message : "Store version publication failed.");
			process.exitCode = 1;
		});
}
