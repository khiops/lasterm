import type { FastifyInstance } from "fastify";

const LATEST_RELEASE = "https://api.github.com/repos/khiops/lasterm/releases/latest";
const MAX_RESPONSE_BYTES = 256 * 1024;
const STABLE_TAG = /^v(?:0|[1-9]\d{0,7})\.(?:0|[1-9]\d{0,7})\.(?:0|[1-9]\d{0,7})$/;

async function publishedVersion(): Promise<string | null> {
	try {
		const response = await fetch(LATEST_RELEASE, {
			headers: { Accept: "application/vnd.github+json", "User-Agent": "lasterm-release-check" },
			redirect: "error",
			signal: AbortSignal.timeout(3_000),
		});
		if (!response.ok || !response.body) {
			await response.body?.cancel();
			return null;
		}
		const decoder = new TextDecoder();
		let bytes = 0;
		let json = "";
		for await (const chunk of response.body) {
			bytes += chunk.byteLength;
			if (bytes > MAX_RESPONSE_BYTES) return null;
			json += decoder.decode(chunk, { stream: true });
		}
		const release: { tag_name?: unknown; draft?: unknown; prerelease?: unknown } = JSON.parse(
			json + decoder.decode(),
		);
		return release.draft === false &&
			release.prerelease === false &&
			typeof release.tag_name === "string" &&
			STABLE_TAG.test(release.tag_name)
			? release.tag_name.slice(1)
			: null;
	} catch {
		return null;
	}
}

export function registerReleasePublicationRoute(server: FastifyInstance): void {
	let pending: Promise<string | null> | null = null;
	server.get("/api/release/latest", async () => {
		pending ??= publishedVersion().finally(() => {
			pending = null;
		});
		return { version: await pending };
	});
}
