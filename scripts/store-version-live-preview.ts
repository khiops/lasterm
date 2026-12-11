import assert from "node:assert/strict";
import { publishStoreVersion } from "./store-version.ts";

const expectedHead = "5d5dc9a092370862a902394c4a6b87e91463feac";
const readPaths: string[] = [];
const captured: { name: string; version: string; checkedAt: string }[] = [];
const previewFetch: typeof fetch = async (input, init) => {
	const url = new URL(String(input));
	if (url.hostname === "login.microsoftonline.com") {
		assert.equal(init?.method, "POST");
		return fetch(input, init);
	}
	if (url.hostname === "manage.devcenter.microsoft.com") {
		assert.equal(init?.method ?? "GET", "GET");
		readPaths.push(url.pathname);
		return fetch(input, init);
	}
	assert.equal(url.hostname, "api.github.com");
	const { query, variables } = JSON.parse(String(init?.body));
	if (query.includes("mutation") && query.includes("createRef(")) {
		assert.equal(variables.input.name, "refs/heads/store-publication");
		assert.equal(variables.input.oid, expectedHead);
	} else if (query.includes("mutation") && query.includes("createCommitOnBranch(")) {
		assert.deepEqual(variables.input.branch, {
			repositoryNameWithOwner: "khiops/lasterm",
			branchName: "store-publication",
		});
		assert.equal(variables.input.expectedHeadOid, expectedHead);
		assert.equal(variables.input.fileChanges.additions.length, 1);
		const { path, contents } = variables.input.fileChanges.additions[0];
		const manifest = JSON.parse(Buffer.from(contents, "base64").toString("utf8"));
		captured.push({ name: path, version: manifest.version, checkedAt: manifest.checkedAt });
	} else {
		assert.match(query, /ref\(qualifiedName: "refs\/heads\/store-publication"\)/);
		return Response.json({ data: { repository: { id: "local-preview", ref: null } } });
	}
	return Response.json({ data: {} });
};

const result = await publishStoreVersion({
	product: process.env.PRODUCT_ID ?? "",
	tenant: process.env.TENANT_ID ?? "",
	client: process.env.CLIENT_ID ?? "",
	secret: process.env.CLIENT_SECRET ?? "",
	githubToken: "preview-interceptor",
	mainSha: expectedHead,
}, previewFetch);
assert.equal(result, "published");
assert.equal(captured.length, 1);
assert.equal(captured[0]!.name, "store-version.json");
assert.equal(captured[0]!.version, "0.28.0");
const app = "/v1.0/my/applications/9P82QRJ6VDWL";
const submission = `${app}/submissions/1152921505702676817`;
assert.equal(readPaths[0], app);
assert.deepEqual(readPaths.slice(1, 3).sort(), [submission, `${submission}/status`].sort());
assert.deepEqual(readPaths.slice(3), [app]);
console.log(JSON.stringify({ revision: expectedHead, storeReads: readPaths.length, preview: captured[0] }));
