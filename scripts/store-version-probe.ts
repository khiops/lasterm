import { connectStore } from "./store-draft.ts";

const product = process.env.PRODUCT_ID ?? "";
const { api } = await connectStore({
	product,
	tenant: process.env.TENANT_ID ?? "",
	client: process.env.CLIENT_ID ?? "",
	secret: process.env.CLIENT_SECRET ?? "",
});

function field(value: unknown, pattern: RegExp): string | null {
	return typeof value === "string" && pattern.test(value) ? value : null;
}

const app = await api<{
	id?: unknown;
	packageFamilyName?: unknown;
	packageIdentityName?: unknown;
	publisherName?: unknown;
	lastPublishedApplicationSubmission?: { id?: unknown };
}>("");
const id = field(app.lastPublishedApplicationSubmission?.id, /^[1-9][0-9]{0,20}$/);
console.log(JSON.stringify({
	productMatches: app.id === product,
	family: field(app.packageFamilyName, /^[a-z0-9._-]{1,100}$/i),
	familyState: app.packageFamilyName == null ? "missing" : app.packageFamilyName === "" ? "empty" : typeof app.packageFamilyName,
	identity: field(app.packageIdentityName, /^[a-z0-9.-]{1,50}$/i),
	publisher: field(app.publisherName, /^CN=[a-z0-9 .-]{1,100}$/i),
	hasPublisher: typeof app.publisherName === "string" && app.publisherName.length > 0,
	publishedId: id,
}));
if (id) {
	const [detail, receipt] = await Promise.all([
		api<{
			id?: unknown;
			status?: unknown;
			visibility?: unknown;
			packageDeliveryOptions?: { packageRollout?: { isPackageRollout?: unknown; packageRolloutStatus?: unknown } };
			applicationPackages?: { fileName?: unknown; fileStatus?: unknown; architecture?: unknown; version?: unknown }[];
		}>(`/submissions/${id}`),
		api<{ status?: unknown }>(`/submissions/${id}/status`),
	]);
	const word = /^[a-z0-9]{1,45}$/i;
	const rollout = detail.packageDeliveryOptions?.packageRollout;
	console.log(JSON.stringify({
		detailMatches: detail.id === id,
		detailStatus: field(detail.status, word),
		receiptStatus: field(receipt.status, word),
		visibility: field(detail.visibility, word),
		rollout: rollout && {
			enabled: rollout.isPackageRollout === true,
			status: field(rollout.packageRolloutStatus, word),
		},
		packages: detail.applicationPackages?.slice(0, 5).map((pack) => ({
			fileName: field(pack.fileName, /^Lasterm_[0-9.]+_x64\.msix$/),
			fileStatus: field(pack.fileStatus, word),
			architecture: field(pack.architecture, word),
			version: field(pack.version, /^[0-9.]{3,30}$/),
		})),
	}));
}
