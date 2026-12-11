import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { applyListings, languageOf, readListings, whatsNew } from "./store-listing.ts";

type Json = Record<string, unknown>;
type Package = { fileName: string; fileStatus: string; version?: string | null };
type Submission = Json & {
	id: string;
	status: string;
	fileUploadUrl?: string;
	applicationPackages?: Package[];
	pricing?: { priceId?: string; marketSpecificPricings?: Record<string, string> | null };
	targetPublishMode: string;
	targetPublishDate?: string;
	visibility: string;
};
type App = {
	id: string;
	pendingApplicationSubmission?: { id: string };
	lastPublishedApplicationSubmission?: { id: string };
};
type StoreStatus = { status: string };

const STORE = "https://manage.devcenter.microsoft.com";
const PACKAGING = fileURLToPath(new URL("../packaging/store", import.meta.url));
const MODES = ["Immediate", "Manual", "SpecificDate"];
const CONFIRMED = [
	"PreProcessing",
	"Certification",
	"PendingPublication",
	"Release",
	"Publishing",
	"Published",
];
const FAILED = [
	"Canceled",
	"CommitFailed",
	"PreProcessingFailed",
	"CertificationFailed",
	"ReleaseFailed",
	"PublishFailed",
];

function isId(id: unknown): id is string {
	return typeof id === "string" && /^[1-9][0-9]*$/.test(id);
}

function readNews(version: string) {
	try {
		const folder = join(PACKAGING, "recovery", version);
		const fragments = Object.fromEntries(
			readdirSync(folder)
				.filter((name) => name.endsWith(".md"))
				.map((name) => [name, readFileSync(join(folder, name), "utf8")]),
		);
		if (!Object.keys(fragments).length) throw new Error("Missing fragments");
		const listings = readListings(PACKAGING);
		const notes = whatsNew(fragments, [...new Set(listings.map(languageOf))], version);
		return listings.map((listing) => ({
			locale: listing.locale,
			fields: { releaseNotes: notes[languageOf(listing)] ?? "" },
		}));
	} catch {
		throw new Error(`Store recovery notes for ${version} are missing or invalid.`);
	}
}

function writable(submission: Submission) {
	const { id, status, statusDetails, fileUploadUrl, ...payload } = submission;
	return payload;
}

function validateDraft(draft: Submission, id: string, version: string) {
	if (draft.id !== id || draft.status !== "PendingCommit") {
		throw new Error("The requested submission is no longer an editable draft.");
	}
	if (
		!MODES.includes(draft.targetPublishMode) ||
		!["Public", "Private", "Hidden", "NotSet"].includes(draft.visibility)
	) {
		throw new Error("The draft has an unknown publication mode or visibility.");
	}
	const overrides = draft.pricing?.marketSpecificPricings;
	if (
		draft.pricing?.priceId !== "Free" ||
		(overrides != null &&
			(typeof overrides !== "object" ||
				Array.isArray(overrides) ||
				Object.values(overrides).some((price) => price !== "Free" && price !== "NotAvailable")))
	) {
		throw new Error("The draft has an unsupported base price or market override.");
	}
	const packages = draft.applicationPackages ?? [];
	const current = packages.filter((pkg) => pkg.fileStatus !== "PendingDelete");
	const retiring = packages.filter((pkg) => pkg.fileStatus === "PendingDelete");
	const filename = `Lasterm_${version}.0_x64.msix`;
	const existing = current[0];
	if (
		current.length !== 1 ||
		retiring.length > 1 ||
		!existing ||
		existing.fileName !== filename ||
		!["PendingUpload", "Uploaded"].includes(existing.fileStatus) ||
		(existing.version && existing.version !== `${version}.0`)
	) {
		throw new Error(`The draft does not contain the expected package plan for ${filename}.`);
	}
	return { existing, retiring: retiring[0] };
}

function stagedBlob(draft: Submission) {
	const url = URL.parse(draft.fileUploadUrl ?? "");
	if (
		url?.protocol !== "https:" ||
		!/^[a-z0-9]+\.blob\.core\.windows\.net$/.test(url.hostname) ||
		url.port ||
		url.username ||
		url.password ||
		!url.search ||
		!/^\/[^/]+\/.+/.test(url.pathname) ||
		[...url.searchParams.keys()].some((key) =>
			["comp", "restype", "snapshot", "versionid"].includes(key.toLowerCase()),
		)
	) {
		throw new Error("Partner Center did not provide a usable staging URL.");
	}
	return url;
}

function statusOf(result: StoreStatus) {
	if (
		CONFIRMED.includes(result.status) ||
		FAILED.includes(result.status) ||
		["None", "PendingCommit", "CommitStarted"].includes(result.status)
	) {
		return result.status;
	}
	throw new Error("Partner Center returned an unrecognized submission status.");
}

export interface StoreCredentials {
	product: string;
	tenant: string;
	client: string;
	secret: string;
}

export async function connectStore(
	{ product, tenant, client, secret }: StoreCredentials,
	fetcher = fetch,
) {
	if (!/^[A-Z0-9]{12}$/.test(product) || !/^[a-f0-9-]{36}$/i.test(tenant) || !client || !secret) {
		throw new Error("The Store product or Entra credentials are missing or invalid.");
	}
	async function request(url: string | URL, label: string, init?: RequestInit) {
		let response: Response;
		try {
			response = await fetcher(url, {
				...init,
				redirect: "error",
				signal: AbortSignal.timeout(20_000),
			});
		} catch {
			throw new Error(`${label}: request failed.`);
		}
		if (!response.ok) throw new Error(`${label}: HTTP ${response.status}.`);
		return response;
	}

	const auth = await request(
		`https://login.microsoftonline.com/${tenant}/oauth2/token`,
		"Entra authentication",
		{
			method: "POST",
			body: new URLSearchParams({
				grant_type: "client_credentials",
				client_id: client,
				client_secret: secret,
				resource: STORE,
			}),
		},
	);
	const credentials = (await auth.json().catch(() => undefined)) as
		| { access_token?: unknown }
		| undefined;
	const token = credentials?.access_token;
	if (typeof token !== "string" || !token) throw new Error("Entra did not return an access token.");

	async function api<T>(path: string, method = "GET", payload?: Json): Promise<T> {
		const response = await request(
			`${STORE}/v1.0/my/applications/${product}${path}`,
			`Store ${method}`,
			{
				method,
				headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
				body: payload === undefined ? null : JSON.stringify(payload),
			},
		);
		try {
			return (await response.json()) as T;
		} catch {
			throw new Error(`Store ${method}: invalid JSON response.`);
		}
	}
	return { api, request };
}

interface Recovery extends StoreCredentials {
	operation: string;
	version: string;
	submissionId?: string;
}

export async function recoverStoreDraft(
	options: Recovery,
	fetcher = fetch,
	log: (message: string) => void = console.log,
) {
	const { operation, version, submissionId, product } = options;
	if (
		!["preview", "submit", "status"].includes(operation) ||
		!/^\d+\.\d+\.\d+$/.test(version) ||
		((operation !== "preview" || submissionId) && !isId(submissionId))
	) {
		throw new Error(
			"Supply preview, submit or status, a release version, and an ID for submit/status.",
		);
	}
	const notes = operation === "status" ? [] : readNews(version);
	const { api, request } = await connectStore(options, fetcher);
	if (operation === "status") {
		const status = statusOf(await api<StoreStatus>(`/submissions/${submissionId}/status`));
		log(`Store submission ${submissionId}: ${status}`);
		return;
	}
	const app = await api<App>("");
	const id = app.pendingApplicationSubmission?.id;
	if (app.id !== product || !isId(id) || (submissionId && id !== submissionId)) {
		throw new Error("Partner Center does not have the requested pending submission.");
	}
	const path = `/submissions/${id}`;
	const draft = await api<Submission>(path);
	const { existing, retiring } = validateDraft(draft, id, version);
	const updated = applyListings(writable(draft), notes).submission;
	const mode = draft.targetPublishMode;
	let publication = mode;
	if (mode === "SpecificDate") {
		const date = draft.targetPublishDate ?? "";
		const wallTime =
			/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d{1,7})?(?:Z|[+-]\d{2}:?\d{2})$/.exec(date)?.[1];
		const calendarDate = new Date(`${wallTime}Z`);
		if (
			!wallTime ||
			!Number.isFinite(Date.parse(date)) ||
			!Number.isFinite(calendarDate.getTime()) ||
			wallTime !== calendarDate.toISOString().slice(0, 19)
		) {
			throw new Error("The draft's publication date is invalid.");
		}
		publication = `${mode} (${date})`;
	}
	if (retiring) {
		const previousId = app.lastPublishedApplicationSubmission?.id;
		if (!isId(previousId))
			throw new Error("The draft retires a package without a published predecessor.");
		const previous = await api<Submission>(`/submissions/${previousId}`);
		const packages = previous.applicationPackages ?? [];
		if (
			previous.id !== previousId ||
			packages.length !== 1 ||
			packages[0]?.fileName !== retiring.fileName ||
			retiring.fileName === existing.fileName ||
			!/^Lasterm_\d+\.\d+\.\d+\.0_x64\.msix$/.test(retiring.fileName)
		) {
			throw new Error("The draft retires a package other than the previously published MSIX.");
		}
	}
	const blob = existing.fileStatus === "PendingUpload" ? stagedBlob(draft) : undefined;
	if (blob) {
		const head = await request(blob, "Verifying the staged package", { method: "HEAD" });
		if (!(Number(head.headers.get("content-length")) > 0)) {
			throw new Error("Partner Center staging could not be verified.");
		}
	}
	log(
		`Store draft ${id}: ${existing.fileName}, replacing ${retiring?.fileName ?? "none"}, publish mode ${publication}.`,
	);
	if (operation === "preview") return;

	await api<Submission>(path, "PUT", updated);
	const confirmed = await api<Submission>(path);
	validateDraft(confirmed, id, version);
	if (!isDeepStrictEqual(writable(confirmed), updated)) {
		throw new Error(`The reread of Store draft ${id} does not match the reviewed update.`);
	}
	if (blob) {
		const after = stagedBlob(confirmed);
		if (after.origin !== blob.origin || after.pathname !== blob.pathname) {
			throw new Error(`The staged blob changed for Store draft ${id}.`);
		}
	}

	const receipt = statusOf(await api<StoreStatus>(`${path}/commit`, "POST"));
	if (receipt !== "CommitStarted" && !CONFIRMED.includes(receipt)) {
		throw new Error(`Commit for Store submission ${id} returned ${receipt}.`);
	}
	let status = receipt;
	for (let attempt = 0; attempt < 12; attempt++) {
		if (attempt > 0) await delay(5_000);
		try {
			status = statusOf(await api<StoreStatus>(`${path}/status`));
		} catch (error) {
			throw new Error(`Store submission ${id}: last known status ${status}. Check status by ID.`, {
				cause: error,
			});
		}
		if (CONFIRMED.includes(status)) {
			log(`Store submission ${id}: ${status}. Publish mode ${publication}.`);
			return;
		}
		if (status !== "CommitStarted" && status !== "PendingCommit") {
			throw new Error(`Store submission ${id}: ${status}.`);
		}
	}
	throw new Error(
		`Ingestion was not confirmed for Store submission ${id} (last status ${status}). Check status by ID.`,
	);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const [, , operation = "", version = "", submissionId = ""] = process.argv;
	const env = process.env;
	recoverStoreDraft({
		operation,
		version,
		submissionId,
		product: env.PRODUCT_ID ?? "",
		tenant: env.TENANT_ID ?? "",
		client: env.CLIENT_ID ?? "",
		secret: env.CLIENT_SECRET ?? "",
	}).catch((error: unknown) => {
		console.error(error instanceof Error ? error.message : "Store recovery failed.");
		process.exitCode = 1;
	});
}
