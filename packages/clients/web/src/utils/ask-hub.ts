import { useAuthStore } from "../stores/auth.js";
import { hubFetch } from "./hub-fetch.js";
import { hubBaseUrl } from "./hub-url.js";

/** The browser's limit. The desktop's relay ignores it and gives up by itself, after its own. */
const ANSWER_WITHIN_MS = 27_000;

/** Ask the hub, take its answer, and give up when it is too long to come. */
export async function askHub<T>(
	path: string,
	method: string,
	take: (response: Response) => T | Promise<T>,
	{ body, giveUp = new AbortController() }: { body?: unknown; giveUp?: AbortController } = {},
): Promise<T> {
	const limit = setTimeout(() => giveUp.abort(), ANSWER_WITHIN_MS);
	try {
		const response = await hubFetch(`${hubBaseUrl()}${path}`, {
			method,
			headers: {
				Authorization: `Bearer ${useAuthStore().token ?? ""}`,
				...(body === undefined ? {} : { "Content-Type": "application/json" }),
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
			signal: giveUp.signal,
		});
		return await take(response);
	} finally {
		clearTimeout(limit);
	}
}
