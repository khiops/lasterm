import { randomBytes } from "node:crypto";
import { chmod, mkdir, readdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { Client } from "ssh2";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTempDir, removeTempDir } from "../temp-dir.fixture.js";
import { deployAgentIfNeeded, probeSftp, uploadAgentBinary } from "./agent-deployer.js";
import { fixturePosixCommand } from "./posix-reply.fixture.js";
import { attachRemoteDaemon } from "./remote-daemon.js";
import { type SftpServerOptions, startSftpServer } from "./sftp-server.fixture.js";
import { connectWithoutDelay } from "./ssh-nodelay.js";

/** A real ssh2 server on loopback, a client connected to it, and a home directory on disk. */
function useServer(
	options: SftpServerOptions | ((home: string) => SftpServerOptions),
	homeName = "home",
) {
	const state: {
		root: string;
		home: string;
		local: string;
		target: string;
		server: Awaited<ReturnType<typeof startSftpServer>> | undefined;
		client: Client | undefined;
		connectionClosed?: Promise<void>;
	} = { root: "", home: "", local: "", target: "", server: undefined, client: undefined };
	beforeEach(async () => {
		state.root = makeTempDir("lasterm-sftp-");
		state.home = join(state.root, homeName);
		state.local = join(state.root, "binary");
		state.target = join(state.home, ".local/bin/lasterm-agent");
		await mkdir(state.home);
		await writeFile(state.local, "new agent bytes");
		const started = await startSftpServer(
			typeof options === "function" ? options(state.home) : options,
		);
		state.server = started;
		const connection = new Client();
		state.client = connection;
		state.connectionClosed = new Promise<void>((resolve) => connection.once("close", resolve));
		await new Promise<void>((resolve, reject) => {
			connection.once("ready", resolve).once("error", reject);
			// As the hub connects (#873).
			connectWithoutDelay(connection, {
				host: "127.0.0.1",
				port: started.port,
				username: "test",
				password: started.password,
			});
		});
	});
	afterEach(async () => {
		const client = state.client;
		if (client) {
			client.destroy();
			await state.connectionClosed;
		}
		await state.server?.close();
		await chmod(state.home, 0o700);
		await removeTempDir(state.root);
	});
	const connected = (): Client => {
		if (!state.client) throw new Error("Client not connected");
		return state.client;
	};
	const started = (): Awaited<ReturnType<typeof startSftpServer>> => {
		if (!state.server) throw new Error("Server not started");
		return state.server;
	};
	return { state, connected, started };
}

/** Every byte value, then enough random bytes to fill the channel's window more than once. */
function agentBytes(): Buffer {
	return Buffer.concat([Buffer.from([...Array(256).keys()]), randomBytes(3 * 1024 * 1024)]);
}

describe.skipIf(process.platform !== "linux")("POSIX deployment with shell startup output", () => {
	const { state, connected, started } = useServer(
		(home) => ({
			sftp: false,
			prelude: "loading fzf/alt_c\nloading fzf/completion ",
			rewriteStdout: (stdout) => Buffer.concat([stdout, Buffer.from("\nDarwin arm64\n")]),
			allowExec: (command) => {
				if (command.includes('test -x "/')) return false;
				return (
					!/\b(find|mkdir|chmod|mv|rm|cat) /.test(command) || command.includes(`${home}/.local/bin`)
				);
			},
			execEnv: {
				...process.env,
				HOME: home,
				PATH: `${home}/.local/bin:${join(dirname(home), "tools")}`,
				XDG_STATE_HOME: "relative-state",
			},
		}),
		"home  with spaces ",
	);

	it("detects, installs, and reuses the same executable through a noisy SSH shell", async () => {
		const bytes = Buffer.from([0, 0x17, 0x41, 0x80, 0xff]);
		const tools = join(state.root, "tools");
		await mkdir(tools);
		for (const tool of [
			"uname",
			"which",
			"find",
			"mkdir",
			"chmod",
			"mv",
			"rm",
			"cat",
			"wc",
			"sha256sum",
		]) {
			await symlink(`/usr/bin/${tool}`, join(tools, tool));
		}
		const arch = process.arch === "arm64" ? "arm64" : "x64";
		const version = "0.0.0";
		await writeFile(join(state.root, `lasterm-agent-linux-${arch}-${version}`), bytes);
		const client = connected();
		const options = {
			binaryCache: state.root,
			hostname: "loopback.test",
			hostId: "noisy-shell",
			hubVersion: version,
			fetchAgentBinary: vi.fn().mockRejectedValue(new Error("Unexpected download")),
		};
		const host = { os: null, arch: null };

		expect(await deployAgentIfNeeded(client, host, options)).toMatchObject({
			deployed: true,
			remotePath: state.target,
			os: "linux",
			arch,
		});
		expect(await readFile(state.target)).toEqual(bytes);
		expect((await stat(state.target)).mode & 0o777).toBe(0o755);
		expect(await readdir(dirname(state.target))).toEqual(["lasterm-agent"]);
		expect(started().sftpRequests()).toBe(1);

		const reuse = await deployAgentIfNeeded(client, host, options);
		expect(reuse).toMatchObject({
			deployed: false,
			remoteMatchesHubVersionCache: true,
			remotePath: state.target,
		});
		expect(started().execCommands.filter((command) => command.includes("cat >"))).toHaveLength(1);
		expect(options.fetchAgentBinary).not.toHaveBeenCalled();
	});

	it("reads the actual daemon socket directory after the shell prelude", async () => {
		const open = vi.fn(async () => new PassThrough());
		const attachment = await attachRemoteDaemon({
			conn: connected(),
			agentPath: state.target,
			open,
		});
		const socket = join(state.home, ".local/state/lasterm/agent.sock");
		try {
			expect(attachment.paths.socket).toBe(socket);
			expect(open).toHaveBeenCalledWith(connected(), socket);
		} finally {
			attachment.stream.destroy();
		}
	});
});

// uploadAgentBinary's execRename needs a POSIX shell.
describe.skipIf(process.platform === "win32")("agent upload over filesystem SFTP", () => {
	const { state, connected, started } = useServer({ sftp: true });
	const upload = () => uploadAgentBinary(connected(), state.local, state.target, "linux");
	it.each(["password", "none"] as const)(
		"refuses %s authentication without the server password",
		async (method) => {
			const port = started().port;
			const refused = new Client();
			try {
				await expect(
					new Promise<void>((resolve, reject) => {
						refused.once("ready", resolve).once("error", reject);
						refused.connect({
							host: "127.0.0.1",
							port,
							username: "test",
							password: "wrong",
							authHandler: [method],
						});
					}),
				).rejects.toThrow("All configured authentication methods failed");
			} finally {
				const closed = new Promise<void>((resolve) => refused.once("close", resolve));
				refused.destroy();
				await closed;
			}
		},
	);
	it("P1 creates every missing level and uploads executable bytes", async () => {
		await upload();
		expect(await readFile(state.target, "utf8")).toBe("new agent bytes");
		expect((await stat(state.target)).mode & 0o777).toBe(0o755);
	});
	it("P2 replaces an old agent when all directory levels exist", async () => {
		await mkdir(join(state.home, ".local/bin"), { recursive: true });
		await writeFile(state.target, "old agent");
		await upload();
		expect(await readFile(state.target, "utf8")).toBe("new agent bytes");
	});
	it("reports the regular-file ancestor when the transfer fails and leaves no agent bytes", async () => {
		await writeFile(join(state.home, ".local"), "not a directory");
		const failure = upload();
		await expect(failure).rejects.toThrow(`Could not create the directory ${state.home}/.local`);
		await expect(failure).rejects.toThrow("; the transfer also failed:");
		expect(await readdir(state.home, { recursive: true })).toEqual([".local"]);
	});
	// Root ignores the home directory's mode.
	it.skipIf(process.getuid?.() === 0)(
		"R2 reports permission denied at the refused level",
		async () => {
			await chmod(state.home, 0o500);
			const failure = upload();
			await expect(failure).rejects.toThrow(
				`Could not create the directory ${state.home}/.local: Permission denied`,
			);
			await expect(failure).rejects.toThrow("; the transfer also failed:");
			expect(await readdir(state.home)).toEqual([]);
		},
	);

	it("finds SFTP offered, and keeps uploading over it (#722)", async () => {
		const bytes = agentBytes();
		await writeFile(state.local, bytes);
		const support = await probeSftp(connected());
		expect(support).toEqual({ offered: true });

		expect(await uploadAgentBinary(connected(), state.local, state.target, "linux", support)).toBe(
			"sftp",
		);
		expect((await readFile(state.target)).equals(bytes)).toBe(true);
		// The probe's session, then the upload's.
		expect(started().sftpRequests()).toBe(2);
		expect(started().execCommands.filter((command) => command.includes("cat >"))).toEqual([]);
	});
});

describe.skipIf(process.platform === "win32")(
	"agent upload without the SFTP subsystem (#722)",
	() => {
		const { state, connected, started } = useServer({ sftp: false });
		const refused = { offered: false, reason: "Unable to start subsystem: sftp" } as const;

		it("finds SFTP refused at connect time, and says what refused it", async () => {
			expect(await probeSftp(connected())).toEqual(refused);
			expect(started().sftpRequests()).toBe(1);
		});

		it("sends the agent over the exec channel: the same bytes, executable, renamed into place", async () => {
			const bytes = agentBytes();
			await writeFile(state.local, bytes);

			expect(
				await uploadAgentBinary(connected(), state.local, state.target, "linux", refused),
			).toBe("exec");

			expect((await readFile(state.target)).equals(bytes)).toBe(true);
			expect((await stat(state.target)).mode & 0o777).toBe(0o755);
			// Moved into place: nothing else is left beside it.
			expect(await readdir(dirname(state.target))).toEqual(["lasterm-agent"]);
			// The probe already said: SFTP is not asked again.
			expect(started().sftpRequests()).toBe(0);
			const commands = started().execCommands.map(
				(command) => fixturePosixCommand(command) ?? command,
			);
			const write = commands.findIndex((command) => / && cat > \S+ && wc -c < \S+$/.test(command));
			const hash = commands.findIndex((command) => command.startsWith("sha256sum "));
			const mode = commands.findIndex((command) => command.startsWith("chmod 755 -- "));
			const move = commands.findIndex((command) => /^test ! -d \S+ && mv -f -- /.test(command));
			expect([write, hash, mode, move].every((index) => index !== -1)).toBe(true);
			expect(write < hash && hash < mode && mode < move).toBe(true);
		});

		it("replaces an agent already there", async () => {
			await mkdir(dirname(state.target), { recursive: true });
			await writeFile(state.target, "old agent");

			expect(
				await uploadAgentBinary(connected(), state.local, state.target, "linux", refused),
			).toBe("exec");

			expect(await readFile(state.target, "utf8")).toBe("new agent bytes");
			expect(await readdir(dirname(state.target))).toEqual(["lasterm-agent"]);
		});

		it("falls back by itself when nobody probed: SFTP refused, then the exec channel", async () => {
			expect(await uploadAgentBinary(connected(), state.local, state.target, "linux")).toBe("exec");

			expect(await readFile(state.target, "utf8")).toBe("new agent bytes");
			expect(started().sftpRequests()).toBe(1);
		});

		// Root ignores the home directory's mode.
		it.skipIf(process.getuid?.() === 0)(
			"names both attempts when the exec channel fails too, and leaves nothing behind",
			async () => {
				await chmod(state.home, 0o500);

				const failure = uploadAgentBinary(connected(), state.local, state.target, "linux", refused);

				await expect(failure).rejects.toThrow(
					"Could not upload the agent: the server does not offer SFTP (Unable to start subsystem: sftp), " +
						"and the upload over the SSH command channel failed too: Could not upload the agent to ",
				);
				await expect(failure).rejects.toThrow(/: exit 1: mkdir: .*Permission denied/);
				expect(await readdir(state.home)).toEqual([]);
			},
		);
	},
);

for (const edge of [
	{ id: "E1", type: "SETSTAT", step: "make .* executable", sentinel: true },
	{ id: "E2", type: "OPEN", step: "upload the agent to", sentinel: true },
	{ id: "E3", type: "WRITE", step: "upload the agent to", sentinel: true },
	{ id: "E4", type: "STAT", step: "create the directory", sentinel: false },
	{ id: "E5", type: "MKDIR", step: "create the directory", sentinel: false },
	{ id: "E6", type: "SETSTAT", step: "make .* executable", sentinel: true, connection: true },
] as const) {
	describe.skipIf(process.platform === "win32")(`${edge.id} closes on ${edge.type}`, () => {
		const { state, connected, started } = useServer({
			closeOnRequest: { type: edge.type, connection: "connection" in edge && edge.connection },
		});
		it("rejects the upload at the interrupted step", async () => {
			if (edge.sentinel) {
				await mkdir(dirname(state.target), { recursive: true });
				await writeFile(state.target, "sentinel agent bytes");
			}
			if (edge.type === "WRITE") await writeFile(state.local, agentBytes());
			await expect(
				uploadAgentBinary(connected(), state.local, state.target, "linux"),
			).rejects.toThrow(new RegExp(`Could not ${edge.step}.*SFTP channel closed`));
			expect(started().closeFirings()).toBe(1);
			expect(started().firedRequest()).toBe(edge.type);
			if (edge.sentinel) expect(await readFile(state.target, "utf8")).toBe("sentinel agent bytes");
		}, 10_000);
	});
}

describe.skipIf(process.platform === "win32")("E10 successful SFTP teardown", () => {
	const { state, connected, started } = useServer({});
	it("does not reject after the upload has finished", async () => {
		const unhandled: unknown[] = [];
		const logged = vi.spyOn(console, "error").mockImplementation(() => {});
		const onUnhandled = (error: unknown) => {
			unhandled.push(error);
		};
		process.on("unhandledRejection", onUnhandled);
		try {
			expect(await uploadAgentBinary(connected(), state.local, state.target, "linux")).toBe("sftp");
			await started().sftpClosed;
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(unhandled).toEqual([]);
			expect(logged).not.toHaveBeenCalled();
		} finally {
			process.off("unhandledRejection", onUnhandled);
			logged.mockRestore();
		}
	}, 10_000);
});
