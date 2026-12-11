import { fileURLToPath } from "node:url";
import { connectStore, type StoreCredentials } from "./store-draft.ts";

const REPO = "khiops/lasterm";
const BRANCH = "store-publication";
const FILE = "store-version.json";
const PACKAGE_NAME = "O2CSI.Lasterm";
const FAMILY = `${PACKAGE_NAME}_sx7tynvv0nmw4`;
const PUBLISHER = "CN=3DB35F84-A90B-410A-8375-06E93C7AB6C4";
const DAY = 86_400_000;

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

type StoreApp = {
	id: string;
	packageFamilyName?: string | null;
	packageIdentityName?: string;
	publisherName?: string;
	lastPublishedApplicationSubmission?: { id: string };
};
type StorePackage = {
	fileName: string;
	fileStatus: string;
	version: string;
	architecture: string;
};
type StoreSubmission = {
	id: string;
	status: string;
	visibility: string;
	applicationPackages: StorePackage[];
	packageDeliveryOptions?: {
		packageRollout?: { isPackageRollout?: boolean; packageRolloutStatus?: string } | null;
	} | null;
};

function publishedPackage(submission: StoreSubmission): string | null {
	const rollout = submission.packageDeliveryOptions?.packageRollout;
	if (
		submission.visibility === "Private" ||
		submission.visibility === "Hidden" ||
		rollout?.packageRolloutStatus === "PackageRolloutStopped"
	) {
		return null;
	}
	if (submission.visibility !== "Public" || !Array.isArray(submission.applicationPackages)) {
		throw new Error("The published Store submission has an unknown visibility or package list.");
	}
	if (
		rollout != null &&
		rollout.packageRolloutStatus !== "PackageRolloutInProgress" &&
		rollout.packageRolloutStatus !== "PackageRolloutComplete" &&
		!(
			rollout.isPackageRollout === false &&
			rollout.packageRolloutStatus === "PackageRolloutNotStarted"
		)
	) {
		throw new Error("The published Store submission has no confirmed active package rollout.");
	}
	const packages = submission.applicationPackages.filter((pack) => pack.fileStatus === "Uploaded");
	const [pack] = packages;
	const match =
		typeof pack?.version === "string" ? /^(.+)\.(0|[1-9]\d{0,4})$/.exec(pack.version) : null;
	const version = match?.[1];
	if (
		packages.length !== 1 ||
		!pack ||
		pack.architecture?.toLowerCase() !== "x64" ||
		!isVersion(version) ||
		Number(match?.[2]) > 65535 ||
		pack.fileName !== `Lasterm_${version}.0_x64.msix`
	) {
		throw new Error("The published Store submission has no unambiguous production x64 package.");
	}
	return version;
}

async function observeStore(
	credentials: StoreCredentials,
	fetcher: typeof fetch,
	now: () => Date,
): Promise<Manifest> {
	const { api } = await connectStore(credentials, fetcher);
	async function latestId() {
		const app = await api<StoreApp>("");
		const id = app.lastPublishedApplicationSubmission?.id;
		// The package name and publisher together define the family when Partner Center omits it.
		const matchesFamily =
			app.packageFamilyName == null
				? app.packageIdentityName === PACKAGE_NAME && app.publisherName === PUBLISHER
				: app.packageFamilyName === FAMILY;
		if (
			app.id !== credentials.product ||
			!matchesFamily ||
			typeof id !== "string" ||
			!/^[1-9][0-9]*$/.test(id)
		) {
			throw new Error("Partner Center did not identify a published Lasterm submission.");
		}
		return id;
	}
	const id = await latestId();
	const path = `/submissions/${id}`;
	const [detail, receipt] = await Promise.all([
		api<StoreSubmission>(path),
		api<{ status: string }>(`${path}/status`),
	]);
	if (detail.id !== id || detail.status !== "Published" || receipt.status !== "Published") {
		throw new Error("The exact Store submission has not been confirmed Published.");
	}
	const version = publishedPackage(detail);
	if ((await latestId()) !== id) {
		throw new Error("The published Store submission changed during verification.");
	}
	return {
		version,
		checkedAt: now()
			.toISOString()
			.replace(/\.\d{3}Z$/, "Z"),
	};
}

type Ref = { target: { oid: string; file: { type: string; object: { text: string } } | null } };

export async function publishStoreVersion(
	options: StoreCredentials & { githubToken: string; mainSha: string },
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
	const candidate = await observeStore(options, fetcher, now);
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
		if (elapsed <= 0 || (saved.version === candidate.version && elapsed < DAY)) return "unchanged";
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
		product: env.PRODUCT_ID ?? "",
		tenant: env.TENANT_ID ?? "",
		client: env.CLIENT_ID ?? "",
		secret: env.CLIENT_SECRET ?? "",
		githubToken: env.GH_TOKEN ?? "",
		mainSha: env.GITHUB_SHA ?? "",
	})
		.then((outcome) => console.log(`Store version manifest: ${outcome}`))
		.catch((error: unknown) => {
			console.error(error instanceof Error ? error.message : "Store version publication failed.");
			process.exitCode = 1;
		});
}
