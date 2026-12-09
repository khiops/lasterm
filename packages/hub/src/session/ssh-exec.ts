import type { ClientChannel, Client as SshClient } from "ssh2";

const DEFAULT_TIMEOUT_MS = 10_000;
const OUTPUT_LIMIT_MIB = 16;
const OUTPUT_LIMIT_BYTES = OUTPUT_LIMIT_MIB * 1024 * 1024;

export class SshCommandOutputLimitError extends Error {
	constructor() {
		super(`SSH command output exceeded ${OUTPUT_LIMIT_MIB} MiB`);
		this.name = "SshCommandOutputLimitError";
	}
}

/** Consolidate small network chunks so a byte budget also bounds retained allocations. */
class CapturedOutput {
	private buffer = Buffer.alloc(0);
	length = 0;

	append(chunk: Buffer): void {
		const length = this.length + chunk.length;
		if (length > this.buffer.length) {
			const capacity = Math.min(OUTPUT_LIMIT_BYTES, Math.max(length, 4096, this.buffer.length * 2));
			const grown = Buffer.allocUnsafe(capacity);
			this.buffer.copy(grown, 0, 0, this.length);
			this.buffer = grown;
		}
		chunk.copy(this.buffer, this.length);
		this.length = length;
	}

	text(): string {
		return this.buffer.toString("utf8", 0, this.length);
	}

	clear(): void {
		this.buffer = Buffer.alloc(0);
		this.length = 0;
	}
}

/**
 * The most the remote shell's start-up may add to a command's bound (#749).
 *
 * The server runs every command through the account's shell, and that shell
 * may take a while to start before the command does: a PowerShell
 * `DefaultShell` on Windows loads the account's profile first, since sshd
 * passes no `-NoProfile` (six seconds on a development machine). Each command
 * pays it, so a bound that ignored it would leave the command itself little or
 * no time.
 */
export const SHELL_START_CEILING_MS = 30_000;

/** How long the first command of each connection took, its shell's start-up included (#749). */
const shellStarts = new WeakMap<SshClient, number>();

/** Who waits on each connection for its first command to measure the shell (#764). */
const shellStartListeners = new WeakMap<SshClient, Set<(allowanceMs: number) => void>>();

/**
 * What the remote shell's start-up adds to each bound on this connection, as
 * its first command measured it, up to `SHELL_START_CEILING_MS`; null until
 * that command has ended (#749).
 */
export function shellStartAllowance(client: SshClient): number | null {
	return shellStarts.get(client) ?? null;
}

/**
 * Hear `shellStartAllowance` once the first command of this connection has
 * measured it, for a wait that began before (#764). Not called when it is
 * already known: the caller reads it. Returns how to stop listening.
 */
export function onShellStartMeasured(
	client: SshClient,
	listener: (allowanceMs: number) => void,
): () => void {
	let listeners = shellStartListeners.get(client);
	if (listeners === undefined) {
		listeners = new Set();
		shellStartListeners.set(client, listeners);
	}
	listeners.add(listener);
	return () => {
		shellStartListeners.get(client)?.delete(listener);
	};
}

/**
 * Execute a command over SSH and return { stdout, stderr, exitCode }.
 * Resolves when the command exits. Rejects on SSH-level errors, timeout or a
 * reply exceeding the combined stdout and stderr byte budget.
 *
 * The bound is `timeoutMs` plus the shell's start-up on this connection
 * (#749): the first command of a connection may take `SHELL_START_CEILING_MS`
 * more, and what it took, the shell's start-up and its own work, up to that
 * ceiling, is what every later command gets on top of its own bound. A host
 * whose shell starts at once keeps its bounds as they were; one with a slow
 * profile gets the time it needs, measured rather than assumed, since nothing
 * says which shell the server runs.
 *
 * A command that times out has its channel closed (#764), rather than left
 * open until the connection ends: the server closes the command's input and
 * output, and a command still reading or writing them ends. A channel the
 * server opens only after the timeout is closed as soon as it opens.
 *
 * Commands reach the remote shell verbatim over SSH. Callers must quote any
 * values they embed for that shell.
 */
export function sshExec(
	client: SshClient,
	command: string,
	timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
	const boundMs = timeoutMs + (shellStarts.get(client) ?? SHELL_START_CEILING_MS);
	const started = Date.now();
	// The first command of the connection to end says what the shell costs.
	const measure = (): void => {
		if (shellStarts.has(client)) return;
		const allowanceMs = Math.min(Date.now() - started, SHELL_START_CEILING_MS);
		shellStarts.set(client, allowanceMs);
		const listeners = shellStartListeners.get(client);
		shellStartListeners.delete(client);
		for (const listener of listeners ?? []) listener(allowanceMs);
	};
	return new Promise((resolve, reject) => {
		let settled = false;
		let channel: ClientChannel | null = null;
		const stdout = new CapturedOutput();
		const stderr = new CapturedOutput();
		const clearOutput = (): void => {
			stdout.clear();
			stderr.clear();
		};

		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			measure();
			clearOutput();
			if (channel !== null) closeChannel(channel);
			reject(new Error(`SSH exec timed out after ${boundMs}ms: ${command}`));
		}, boundMs);

		client.exec(command, (err, stream) => {
			if (err) {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				reject(err);
				return;
			}
			if (settled) {
				// Nothing reads it: an error on its way out has nowhere else to go.
				stream.on("error", () => {});
				closeChannel(stream);
				return;
			}
			channel = stream;

			const capture = (output: CapturedOutput, chunk: Buffer): void => {
				if (settled) return;
				if (stdout.length + stderr.length + chunk.length > OUTPUT_LIMIT_BYTES) {
					settled = true;
					clearTimeout(timer);
					clearOutput();
					closeChannel(stream);
					reject(new SshCommandOutputLimitError());
					return;
				}
				output.append(chunk);
			};

			stream.on("data", (chunk: Buffer) => capture(stdout, chunk));
			stream.stderr.on("data", (chunk: Buffer) => capture(stderr, chunk));

			stream.on("close", (code: number | null) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				measure();
				resolve({
					stdout: stdout.text(),
					stderr: stderr.text(),
					exitCode: code ?? 1,
				});
				clearOutput();
			});

			stream.on("error", (streamErr: Error) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				clearOutput();
				reject(streamErr);
			});
		});
	});
}

/** Ask the server to close a command's channel (#764). */
function closeChannel(channel: ClientChannel): void {
	try {
		channel.close();
	} catch {
		// The connection is already gone, and the channel with it.
	}
}
