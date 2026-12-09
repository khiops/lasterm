/**
 * Parse the cache directory and expected binary name from the deployer error
 * message shown by `AgentDeployFailed`.
 *
 * Message shape: `Agent binary not found in cache: <path>[. <detail>]`.
 * The path itself may contain periods (`.cache`, version segments, a Windows
 * `.exe` suffix), so the path ends at a sentence-ending period — a period
 * followed by whitespace or end of message — not at the first period.
 *
 * Returns `null` when the message does not contain a path with a directory
 * separator; the caller then shows the original diagnostic instead of guessing
 * a cache directory.
 */
export interface AgentDeployDetails {
	readonly expectedBinary: string;
	readonly cacheDir: string;
}

const CACHE_MESSAGE_PATTERN = /Agent binary not found in cache:\s*(.+?)(?:\.\s|$)/;

// The hub names cache assets `lasterm-agent-<os>-<arch>[-<semver>][.exe]`.
// A parsed basename outside this shape means the sentence boundary was guessed
// wrong (a terminating period without a following space, or a path segment
// containing ". "); fall back to the raw diagnostic instead of a polluted table.
const AGENT_BINARY_NAME_PATTERN = /^lasterm-agent-[\w.-]+$/;

export function parseAgentDeployDetails(message: string): AgentDeployDetails | null {
	const match = message.match(CACHE_MESSAGE_PATTERN);
	if (!match) {
		return null;
	}
	// A path captured up to end-of-message may carry the trailing sentence period.
	const fullPath = (match[1] ?? "").trim().replace(/\.$/, "");
	if (!fullPath) {
		return null;
	}

	const lastSeparator = Math.max(fullPath.lastIndexOf("/"), fullPath.lastIndexOf("\\"));
	if (lastSeparator < 0) {
		return null;
	}

	const expectedBinary = fullPath.slice(lastSeparator + 1);
	const cacheDir = fullPath.slice(0, lastSeparator);
	if (!expectedBinary || !cacheDir || !AGENT_BINARY_NAME_PATTERN.test(expectedBinary)) {
		return null;
	}

	return { expectedBinary, cacheDir };
}
