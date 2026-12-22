import { createHash } from "node:crypto";
import { describe, expect, test, vi } from "vitest";
import { recoverStoreDraft } from "./store-draft.ts";

const PRODUCT = "9P82QRJ6VDWL";
const SUBMISSION = "1152921504621243610";
const PREVIOUS = "1152921504621243609";
const APP_PATH = `/v1.0/my/applications/${PRODUCT}`;
const DRAFT_PATH = `${APP_PATH}/submissions/${SUBMISSION}`;
const OLD_PATH = `${APP_PATH}/submissions/${PREVIOUS}`;
const STAGED = "Lasterm_0.28.0.0_x64.msix";
const RETIRING = "Lasterm_0.27.3.0_x64.msix";
const BLOB = "https://productingestion.blob.core.windows.net/ingestion/fixture?sig=example";
const OPTIONS = {
	operation: "submit",
	version: "0.28.0",
	submissionId: SUBMISSION,
	product: PRODUCT,
	tenant: "00000000-0000-0000-0000-000000000001",
	client: "fixture-client",
	secret: "fixture-secret",
};

function fixture() {
	const draft = {
		id: SUBMISSION,
		status: "PendingCommit",
		fileUploadUrl: BLOB,
		visibility: "Public",
		targetPublishMode: "Manual" as string | undefined,
		targetPublishDate: undefined as string | undefined,
		pricing: {
			priceId: "Free",
			marketSpecificPricings: { FR: "Free", NZ: "NotAvailable" } as Record<string, string>,
		},
		listings: {
			"en-us": { baseListing: { releaseNotes: "Old English", title: "Lasterm" } },
			"fr-fr": { baseListing: { releaseNotes: "Ancien français", title: "Lasterm" } },
			"es-es": { baseListing: { releaseNotes: "Español anterior", title: "Lasterm" } },
			"de-de": { baseListing: { releaseNotes: "Altes Deutsch", title: "Lasterm" } },
			"pt-br": { baseListing: { releaseNotes: "Português anterior", title: "Lasterm" } },
			"zh-cn": { baseListing: { releaseNotes: "旧中文", title: "Lasterm" } },
			"ja-jp": { baseListing: { releaseNotes: "以前の日本語", title: "Lasterm" } },
		},
		applicationPackages: [
			{ fileName: RETIRING, fileStatus: "PendingDelete", version: "0.27.3.0" },
			{ fileName: STAGED, fileStatus: "PendingUpload", version: null },
		],
		packageDeliveryOptions: { isMandatoryUpdate: false },
	};
	const app = {
		id: PRODUCT,
		pendingApplicationSubmission: { id: SUBMISSION },
		lastPublishedApplicationSubmission: { id: PREVIOUS },
	};
	const behavior = {
		stagingLength: "4096",
		retiredFilename: RETIRING,
		status: "Certification",
		statusHttpCode: 200,
		afterUpdate: (value: typeof draft) => value,
	};
	let updated: typeof draft | undefined;
	const requests: { method: string; path: string; auth: string | null }[] = [];
	const fetcher: typeof fetch = async (target, init) => {
		const url = new URL(target instanceof Request ? target.url : target);
		const method = init?.method ?? "GET";
		requests.push({
			method,
			path: url.pathname,
			auth: new Headers(init?.headers).get("authorization"),
		});
		if (url.hostname === "login.microsoftonline.com")
			return Response.json({ access_token: "fixture-token" });
		if (url.hostname.endsWith(".blob.core.windows.net")) {
			return new Response(null, { headers: { "Content-Length": behavior.stagingLength } });
		}
		if (url.pathname === APP_PATH) return Response.json(app);
		if (url.pathname === OLD_PATH) {
			return Response.json({
				id: PREVIOUS,
				applicationPackages: [{ fileName: behavior.retiredFilename }],
			});
		}
		const activeId = app.pendingApplicationSubmission.id;
		const activePath = `${APP_PATH}/submissions/${activeId}`;
		if (url.pathname === activePath && method === "GET") {
			return Response.json(updated ?? { ...draft, id: activeId });
		}
		if (url.pathname === activePath && method === "PUT") {
			const payload = JSON.parse(String(init?.body));
			updated = behavior.afterUpdate({
				...payload,
				id: activeId,
				status: draft.status,
				fileUploadUrl: draft.fileUploadUrl,
			});
			return Response.json(updated);
		}
		if (url.pathname === `${activePath}/commit`) return Response.json({ status: "CommitStarted" });
		if (url.pathname === `${DRAFT_PATH}/status`) {
			return Response.json({ status: behavior.status }, { status: behavior.statusHttpCode });
		}
		throw new Error("Unrecognized fixture request");
	};
	const log = vi.fn<(message: string) => void>();
	return {
		app,
		draft,
		behavior,
		fetcher,
		requests,
		log,
		put: () => updated,
		writes: () =>
			requests.filter(({ method, path }) => path.startsWith(APP_PATH) && method !== "GET"),
	};
}

describe("recover an uploaded Store submission", () => {
	test("sends the exact notes in every language and commits only the verified draft", async () => {
		const api = fixture();
		await recoverStoreDraft(OPTIONS, api.fetcher, api.log);
		expect(
			api.requests
				.filter(({ path }) => path.startsWith(DRAFT_PATH))
				.map(({ method, path }) => [method, path]),
		).toEqual([
			["GET", DRAFT_PATH],
			["PUT", DRAFT_PATH],
			["GET", DRAFT_PATH],
			["POST", `${DRAFT_PATH}/commit`],
			["GET", `${DRAFT_PATH}/status`],
		]);
		expect(api.requests.find(({ method }) => method === "HEAD")?.auth).toBeNull();
		const saved = api.put();
		expect(saved?.applicationPackages).toEqual(api.draft.applicationPackages);
		expect(saved?.pricing).toEqual({
			priceId: "Free",
			marketSpecificPricings: { FR: "Free", NZ: "NotAvailable" },
		});
		expect(saved?.targetPublishMode).toBe("Manual");
		expect(saved?.listings["en-us"].baseListing.title).toBe("Lasterm");
		expect(
			createHash("sha256")
				.update(saved?.listings["en-us"].baseListing.releaseNotes ?? "")
				.digest("hex"),
		).toBe("8588188962178c0a5cc7afd0ef4c12618ca60af9c59cd269f0590036cc9c6829");
		expect(
			createHash("sha256")
				.update(saved?.listings["fr-fr"].baseListing.releaseNotes ?? "")
				.digest("hex"),
		).toBe("5918404b04b6d2bf5fc86942a63f64820f00b960aec0a25dffbc74d4121592f1");
		expect(saved?.listings["es-es"].baseListing.releaseNotes).toMatch(
			/^Versión 0\.28\.0\n\n• Abre /,
		);
		expect(saved?.listings["de-de"].baseListing.releaseNotes).toMatch(
			/^Version 0\.28\.0\n\n• Öffnen /,
		);
		expect(saved?.listings["pt-br"].baseListing.releaseNotes).toMatch(
			/^Versão 0\.28\.0\n\n• Abra /,
		);
		expect(saved?.listings["zh-cn"].baseListing.releaseNotes).toMatch(/^版本 0\.28\.0\n\n• 从文件/);
		expect(saved?.listings["ja-jp"].baseListing.releaseNotes).toMatch(
			/^バージョン 0\.28\.0\n\n• エクス/,
		);
		expect(api.log).toHaveBeenLastCalledWith(
			`Store submission ${SUBMISSION}: Certification. Publish mode Manual.`,
		);
	});

	test("preview and exact-ID status do not change the Store", async () => {
		const api = fixture();
		await recoverStoreDraft({ ...OPTIONS, operation: "preview" }, api.fetcher, api.log);
		expect(api.log).toHaveBeenCalledWith(
			`Store draft ${SUBMISSION}: ${STAGED}, replacing ${RETIRING}, publish mode Manual.`,
		);
		const status = fixture();
		await recoverStoreDraft({ ...OPTIONS, operation: "status" }, status.fetcher, status.log);
		expect(
			status.requests.filter(({ path }) => path.startsWith(APP_PATH)).map(({ path }) => path),
		).toEqual([`${DRAFT_PATH}/status`]);
		expect(api.writes()).toEqual([]);
		expect(status.writes()).toEqual([]);
		await expect(
			recoverStoreDraft(
				{ ...OPTIONS, operation: "preview", submissionId: PREVIOUS },
				api.fetcher,
				api.log,
			),
		).rejects.toThrow("does not have the requested pending submission");
	});

	test("keeps a valid scheduled date with an explicit UTC offset", async () => {
		const api = fixture();
		const date = "2026-12-31T01:00:00.1234567+05:30";
		api.draft.targetPublishMode = "SpecificDate";
		api.draft.targetPublishDate = date;
		await recoverStoreDraft(OPTIONS, api.fetcher, api.log);
		expect(api.put()?.targetPublishDate).toBe(date);
		expect(api.log).toHaveBeenLastCalledWith(
			`Store submission ${SUBMISSION}: Certification. Publish mode SpecificDate (${date}).`,
		);
	});

	test.each([
		[
			"another pending ID",
			(api) => {
				api.app.pendingApplicationSubmission.id = "1152921504621243611";
			},
		],
		[
			"another package",
			(api) => {
				api.draft.applicationPackages[1]!.fileName = RETIRING;
			},
		],
		[
			"a missing staged blob",
			(api) => {
				api.behavior.stagingLength = "0";
			},
		],
		[
			"a different published predecessor",
			(api) => {
				api.behavior.retiredFilename = "Lasterm_0.27.2.0_x64.msix";
			},
		],
		[
			"a missing publication mode",
			(api) => {
				api.draft.targetPublishMode = undefined;
			},
		],
		[
			"an impossible publication date",
			(api) => {
				api.draft.targetPublishMode = "SpecificDate";
				api.draft.targetPublishDate = "2026-02-30T00:00:00Z";
			},
		],
		[
			"a staging URL for a blob snapshot",
			(api) => {
				api.draft.fileUploadUrl += "&snapshot=2026-12-11T00:00:00Z";
			},
		],
		[
			"a paid market",
			(api) => {
				api.draft.pricing.marketSpecificPricings.FR = "Tier2";
			},
		],
		[
			"a missing French listing",
			(api) => {
				Reflect.deleteProperty(api.draft.listings, "fr-fr");
			},
		],
	] satisfies [string, (api: ReturnType<typeof fixture>) => void][])(
		"does not write with %s",
		async (_label, change) => {
			const api = fixture();
			change(api);
			await expect(recoverStoreDraft(OPTIONS, api.fetcher, api.log)).rejects.toThrow();
			expect(api.writes()).toEqual([]);
		},
	);

	test.each([
		[
			"a lost French note",
			(draft) => {
				draft.listings["fr-fr"].baseListing.releaseNotes = "wrong";
			},
		],
		[
			"a different publication mode",
			(draft) => {
				draft.targetPublishMode = "Immediate";
			},
		],
		[
			"a different blob",
			(draft) => {
				draft.fileUploadUrl = BLOB.replace("fixture", "replacement");
			},
		],
	] satisfies [string, (draft: ReturnType<typeof fixture>["draft"]) => void][])(
		"does not commit after rereading %s",
		async (_label, change) => {
			const api = fixture();
			api.behavior.afterUpdate = (draft) => {
				change(draft);
				return draft;
			};
			await expect(recoverStoreDraft(OPTIONS, api.fetcher, api.log)).rejects.toThrow();
			expect(api.writes().map(({ method }) => method)).toEqual(["PUT"]);
		},
	);

	test("an acknowledged commit followed by a failure is reported as a failure", async () => {
		const api = fixture();
		api.behavior.status = "CommitFailed";
		await expect(recoverStoreDraft(OPTIONS, api.fetcher, api.log)).rejects.toThrow("CommitFailed");
		expect(api.writes().map(({ method }) => method)).toEqual(["PUT", "POST"]);
	});

	test("an unavailable status retains the acknowledged ID and sends one commit", async () => {
		const api = fixture();
		api.behavior.statusHttpCode = 503;
		await expect(recoverStoreDraft(OPTIONS, api.fetcher, api.log)).rejects.toThrow(
			`Store submission ${SUBMISSION}: last known status CommitStarted`,
		);
		expect(api.writes().map(({ method }) => method)).toEqual(["PUT", "POST"]);
	});
});
