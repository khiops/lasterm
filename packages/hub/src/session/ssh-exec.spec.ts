import { EventEmitter } from "node:events";
import type { Client as SshClient } from "ssh2";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExecFileBackend } from "../files/exec-files.js";
import { SHELL_START_CEILING_MS, shellStartAllowance, sshExec } from "./ssh-exec.js";

// ─── Mock SSH stream ──────────────────────────────────────────────────────────

class MockSshStream extends EventEmitter {
	readonly stderr = new EventEmitter();
	/** ssh2's `Channel.close()`: asks the server to close the channel. */
	readonly close = vi.fn();

	simulateOutput(stdout: string, stderr: string, exitCode: number): void {
		if (stdout) this.emit("data", Buffer.from(stdout));
		if (stderr) this.stderr.emit("data", Buffer.from(stderr));
		this.emit("close", exitCode);
	}

	simulateError(err: Error): void {
		this.emit("error", err);
	}
}

// ─── Mock SSH client ──────────────────────────────────────────────────────────

function makeMockClient(stream: MockSshStream | null, execErr?: Error): SshClient {
	return {
		exec: vi.fn((_command: string, cb: (err: Error | undefined, stream: MockSshStream) => void) => {
			if (execErr) {
				cb(execErr, null as unknown as MockSshStream);
				return;
			}
			cb(undefined, stream!);
		}),
	} as unknown as SshClient;
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("sshExec", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it.each([
		{ stdoutCharacters: 6_291_456, stderrCharacters: 2_097_152 },
		{ stdoutCharacters: 2_097_152, stderrCharacters: 6_291_456 },
	])("keeps a combined 16 MiB reply with $stdoutCharacters stdout characters", async (sizes) => {
		const stream = new MockSshStream();
		const client = makeMockClient(stream);
		const reading = sshExec(client, "read metadata");
		const stdout = "é".repeat(sizes.stdoutCharacters);
		const stderr = "ø".repeat(sizes.stderrCharacters);
		const outBytes = Buffer.from(stdout);
		const errBytes = Buffer.from(stderr);
		stream.emit("data", outBytes.subarray(0, 3));
		stream.emit("data", outBytes.subarray(3));
		stream.stderr.emit("data", errBytes.subarray(0, 3));
		stream.stderr.emit("data", errBytes.subarray(3));
		stream.emit("close", 7);
		await expect(reading).resolves.toEqual({ stdout, stderr, exitCode: 7 });
		expect(stream.close).not.toHaveBeenCalled();
	});

	it.each(["stdout", "stderr"] as const)(
		"refuses an extra byte on %s and keeps the connection usable",
		async (lane) => {
			const stream = new MockSshStream();
			const next = new MockSshStream();
			const replies = [stream, next];
			const end = vi.fn();
			const client = {
				exec: (_command: string, callback: (err: undefined, channel: MockSshStream) => void) =>
					callback(undefined, replies.shift()!),
				end,
			} as unknown as SshClient;
			if (lane === "stderr") {
				stream.close.mockImplementationOnce(() => {
					throw new Error("Unable to close channel");
				});
			}
			const refusal = expect(sshExec(client, "read metadata")).rejects.toMatchObject({
				name: "SshCommandOutputLimitError",
				message: "SSH command output exceeded 16 MiB",
			});
			const bytes = Buffer.from("é".repeat(4_194_304));
			stream.emit("data", bytes);
			stream.stderr.emit("data", bytes);
			const emitter = lane === "stdout" ? stream : stream.stderr;
			emitter.emit("data", Buffer.from("x"));
			expect(stream.close).toHaveBeenCalledOnce();
			expect(vi.getTimerCount()).toBe(0);
			expect(shellStartAllowance(client)).toBeNull();
			expect(end).not.toHaveBeenCalled();
			await refusal;
			const stillConnected = sshExec(client, "read another reply");
			expect(replies).toHaveLength(0);
			const lateStdout = bytes.subarray();
			const lateStderr = bytes.subarray();
			const lateStdoutCopy = vi.spyOn(lateStdout, "copy");
			const lateStderrCopy = vi.spyOn(lateStderr, "copy");
			stream.emit("data", lateStdout);
			stream.stderr.emit("data", lateStderr);
			emitter.emit("data", Buffer.from("x"));
			stream.simulateError(new Error("late stream error"));
			stream.emit("close", 0);
			expect(stream.close).toHaveBeenCalledOnce();
			expect(shellStartAllowance(client)).toBeNull();
			expect(lateStdoutCopy).not.toHaveBeenCalled();
			expect(lateStderrCopy).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(37);
			next.simulateOutput("ready", "", 0);
			await expect(stillConnected).resolves.toEqual({ stdout: "ready", stderr: "", exitCode: 0 });
			expect(shellStartAllowance(client)).toBe(37);
			expect(end).not.toHaveBeenCalled();
		},
	);

	it("reports an oversized one-shot Windows directory listing as a file error", async () => {
		const stream = new MockSshStream();
		const files = new ExecFileBackend(makeMockClient(stream), "windows", () => false);
		const refused = expect(files.list("C:\\Users", true)).rejects.toMatchObject({
			code: "FILE_ACCESS_FAILED",
			message: "The folder could not be listed: SSH command output exceeded 16 MiB",
		});
		stream.emit("data", Buffer.alloc(16_777_217, 0x61));
		await refused;
		expect(stream.close).toHaveBeenCalledOnce();
	});

	it("resolves with stdout, stderr, and exitCode=0 on success", async () => {
		const stream = new MockSshStream();
		const client = makeMockClient(stream);

		const promise = sshExec(client, "echo hello");
		stream.simulateOutput("hello\n", "", 0);

		const result = await promise;
		expect(result.stdout).toBe("hello\n");
		expect(result.stderr).toBe("");
		expect(result.exitCode).toBe(0);
	});

	it("captures stderr output", async () => {
		const stream = new MockSshStream();
		const client = makeMockClient(stream);

		const promise = sshExec(client, "ls /no-such-dir");
		stream.simulateOutput("", "ls: cannot access '/no-such-dir': No such file or directory\n", 2);

		const result = await promise;
		expect(result.stdout).toBe("");
		expect(result.stderr).toContain("No such file or directory");
		expect(result.exitCode).toBe(2);
	});

	it("resolves with exitCode=1 when stream closes with null code", async () => {
		const stream = new MockSshStream();
		const client = makeMockClient(stream);

		const promise = sshExec(client, "signal-killed-cmd");
		// Simulate stream close with null (signal-killed process) — synchronous emit
		// because fake timers intercept setImmediate
		stream.emit("close", null);

		const result = await promise;
		expect(result.exitCode).toBe(1);
	});

	it("rejects when ssh2 exec returns an error", async () => {
		const execErr = new Error("SSH channel open failed");
		const client = makeMockClient(null, execErr);

		await expect(sshExec(client, "any-cmd")).rejects.toThrow("SSH channel open failed");
	});

	it("rejects when stream emits an error event", async () => {
		const stream = new MockSshStream();
		const client = makeMockClient(stream);

		const promise = sshExec(client, "cmd");
		// Synchronous emit — fake timers intercept setImmediate
		stream.simulateError(new Error("stream read error"));

		await expect(promise).rejects.toThrow("stream read error");
	});

	it("rejects on timeout and clears the timer", async () => {
		const stream = new MockSshStream();
		const client = makeMockClient(stream);
		// The connection's first command: its shell started at once.
		const first = sshExec(client, "true");
		stream.simulateOutput("", "", 0);
		await first;

		const promise = sshExec(client, "hanging-cmd", 500);
		// Advance timers past the timeout without resolving the stream
		vi.advanceTimersByTime(600);

		await expect(promise).rejects.toThrow("SSH exec timed out after 500ms: hanging-cmd");
	});

	// A command given up on is not left running on the remote host, its channel
	// open until the connection ends (#764).
	it("closes the channel of a command it gave up on", async () => {
		const stream = new MockSshStream();
		const client = makeMockClient(stream);
		const first = sshExec(client, "true");
		stream.simulateOutput("", "", 0);
		await first;
		expect(stream.close).not.toHaveBeenCalled();

		const hanging = new MockSshStream();
		vi.mocked(client.exec).mockImplementationOnce(((
			_command: string,
			cb: (err: Error | undefined, stream: unknown) => void,
		) => cb(undefined, hanging)) as never);
		const promise = sshExec(client, "hanging-cmd", 500);
		vi.advanceTimersByTime(499);
		expect(hanging.close).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);

		await expect(promise).rejects.toThrow("SSH exec timed out after 500ms: hanging-cmd");
		expect(hanging.close).toHaveBeenCalledTimes(1);
	});

	it("closes a channel the server opens only once the command was given up on", async () => {
		const stream = new MockSshStream();
		let open: (err: Error | undefined, stream: MockSshStream) => void = () => {};
		const client = {
			exec: vi.fn((_command: string, cb: typeof open) => {
				open = cb;
			}),
		} as unknown as SshClient;

		const promise = sshExec(client, "late-cmd", 500);
		vi.advanceTimersByTime(500 + SHELL_START_CEILING_MS);
		await expect(promise).rejects.toThrow("SSH exec timed out");

		open(undefined, stream);
		expect(stream.close).toHaveBeenCalledTimes(1);
	});

	// A PowerShell DefaultShell loads the account's profile before every
	// command (#749): the first command pays it with the rest, and says what it
	// costs.
	describe("the shell's start-up (#749)", () => {
		/** A client whose every command answers once `ms` have passed. */
		function slowShell(ms: number): SshClient {
			return {
				exec: vi.fn((_command: string, cb: (err: Error | undefined, stream: unknown) => void) => {
					const stream = new MockSshStream();
					cb(undefined, stream);
					setTimeout(() => stream.simulateOutput("ok", "", 0), ms);
				}),
			} as unknown as SshClient;
		}

		it("lets the first command of a connection take its bound and the ceiling", async () => {
			const client = slowShell(SHELL_START_CEILING_MS + 400);
			expect(shellStartAllowance(client)).toBeNull();

			const first = sshExec(client, "first", 500);
			vi.advanceTimersByTime(SHELL_START_CEILING_MS + 400);

			await expect(first).resolves.toMatchObject({ stdout: "ok" });
			expect(shellStartAllowance(client)).toBe(SHELL_START_CEILING_MS);
		});

		it("gives every later command what the first one took on top of its bound", async () => {
			const client = slowShell(7_000);
			const first = sshExec(client, "first");
			vi.advanceTimersByTime(7_000);
			await first;
			expect(shellStartAllowance(client)).toBe(7_000);

			// A 5 s bound alone would not do: the shell takes 7.
			const second = sshExec(client, "second", 5_000);
			vi.advanceTimersByTime(7_000);
			await expect(second).resolves.toMatchObject({ exitCode: 0 });
			// Another connection measures its own.
			expect(shellStartAllowance(slowShell(7_000))).toBeNull();
		});

		it("bounds a later command by its own bound and the shell's start-up", async () => {
			const client = slowShell(3_000);
			const first = sshExec(client, "first");
			vi.advanceTimersByTime(3_000);
			await first;

			const stream = new MockSshStream();
			vi.mocked(client.exec).mockImplementationOnce(((
				_command: string,
				cb: (err: Error | undefined, stream: unknown) => void,
			) => cb(undefined, stream)) as never);
			const hanging = sshExec(client, "hanging", 1_000);
			vi.advanceTimersByTime(3_999);
			stream.emit("data", Buffer.from("not yet"));
			vi.advanceTimersByTime(1);

			await expect(hanging).rejects.toThrow("SSH exec timed out after 4000ms: hanging");
		});

		it("gives later commands the ceiling when the first one never ended", async () => {
			const stream = new MockSshStream();
			const client = makeMockClient(stream);

			const first = sshExec(client, "first", 1_000);
			vi.advanceTimersByTime(1_000 + SHELL_START_CEILING_MS);

			await expect(first).rejects.toThrow(
				`SSH exec timed out after ${1_000 + SHELL_START_CEILING_MS}ms: first`,
			);
			expect(shellStartAllowance(client)).toBe(SHELL_START_CEILING_MS);
		});

		it("measures nothing from a command the server refused to start", async () => {
			const client = makeMockClient(null, new Error("channel open failed"));
			await expect(sshExec(client, "first")).rejects.toThrow("channel open failed");
			expect(shellStartAllowance(client)).toBeNull();
		});
	});

	it("concatenates multiple data chunks into a single stdout string", async () => {
		const stream = new MockSshStream();
		const client = makeMockClient(stream);

		const promise = sshExec(client, "cat large-file");
		stream.emit("data", Buffer.from("chunk1"));
		stream.emit("data", Buffer.from("chunk2"));
		stream.emit("data", Buffer.from("chunk3"));
		stream.emit("close", 0);

		const result = await promise;
		expect(result.stdout).toBe("chunk1chunk2chunk3");
	});

	it("does not reject twice when both close and error fire", async () => {
		const stream = new MockSshStream();
		const client = makeMockClient(stream);

		const promise = sshExec(client, "cmd");
		stream.emit("close", 0);
		// Subsequent error should be ignored (already settled)
		stream.emit("error", new Error("late error"));

		const result = await promise;
		expect(result.exitCode).toBe(0);
	});

	it("uses the default 10-second timeout when none is specified", () => {
		const stream = new MockSshStream();
		const client = makeMockClient(stream);

		// Just verify the call doesn't reject immediately — timer would fire at 10s
		const promise = sshExec(client, "slow-cmd");

		// Advance by 9 seconds — should still be pending
		vi.advanceTimersByTime(9_000);

		// Resolve to avoid hanging test
		stream.simulateOutput("done", "", 0);
		return expect(promise).resolves.toMatchObject({ exitCode: 0 });
	});
});
