import { execFile, execFileSync } from "node:child_process";
import {
	promises as fs,
	mkdirSync,
	readdirSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { get } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Client as SshClient } from "ssh2";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WINDOWS_REPLY_MARKER } from "../session/ssh-file-transport.js";
import { FakeFilesAgent } from "./agent-files.fixture.js";
import { denyListing } from "./denied-folder.fixture.js";
import { ExecFileBackend } from "./exec-files.js";
import { FileAccessError } from "./host-files.js";
import {
	execKind,
	HOST,
	KINDS,
	LOCAL,
	type ReadBackendKind,
	type ReadHarness,
	sftpKind,
} from "./read-host.fixture.js";
import type { TreeEntry } from "./tree.js";
import { machineStyle, windowsMachine } from "./upload-backends.fixture.js";

/**
 * Everything a folder holds (#840), over each way the hub reaches a host's
 * files, through the route a client calls.
 */

type StartOptions = NonNullable<Parameters<ReadBackendKind["start"]>[0]>;

let harness: ReadHarness | null = null;
/** What a test must give back before its folder can be removed. */
let restore: (() => void)[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	syncBuiltinESMExports();
	for (const undo of restore) undo();
	restore = [];
	await harness?.close();
	harness = null;
});

async function start(kind: ReadBackendKind, options: StartOptions = {}): Promise<ReadHarness> {
	harness = await kind.start(options);
	return harness;
}

const treeUrl = (path: string) => `/api/hosts/${HOST}/files/tree?path=${encodeURIComponent(path)}`;

function ask(h: ReadHarness, path = h.at()) {
	return h.server.inject({ method: "GET", url: treeUrl(path) });
}

async function entriesOf(h: ReadHarness, path = h.at()): Promise<TreeEntry[]> {
	const response = await ask(h, path);
	expect(response.statusCode, response.body.slice(0, 500)).toBe(200);
	const tree = response.json<{ path: string; entries: TreeEntry[] }>();
	expect(tree.path).toBe(path);
	return tree.entries;
}

/** Each entry's kind by its path, with its code when it has one. */
function kindsOf(entries: readonly TreeEntry[]): Record<string, string> {
	expect(new Set(entries.map((entry) => entry.rel_path)).size).toBe(entries.length);
	return Object.fromEntries(
		entries.map(({ rel_path, kind, code }) => [
			rel_path,
			code === undefined ? kind : `${kind} ${code}`,
		]),
	);
}

const lastName = (path: string) => path.split(/[\\/]/).at(-1);

/** Make the hub's own `lstat` of a path with one of these names do its action, then go on. */
function onLocalLstat(actions: Record<string, () => void>): void {
	const lstat = fs.lstat.bind(fs);
	vi.spyOn(fs, "lstat").mockImplementation((async (path: string, options?: object) => {
		actions[lastName(path) ?? ""]?.();
		return lstat(path, options);
	}) as typeof fs.lstat);
	syncBuiltinESMExports();
}

/** An environment whose `stat` runs `first` in its shell, then what it is. */
function statAfter(first: string): NodeJS.ProcessEnv {
	const bin = join(process.env.TMPDIR ?? "/tmp", `lasterm-stat-${process.pid}-${Date.now()}`);
	mkdirSync(bin);
	restore.push(() => rmSync(bin, { recursive: true, force: true }));
	const real = execFileSync("/bin/sh", ["-c", "command -v stat"]).toString().trim();
	writeFileSync(join(bin, "stat"), `#!/bin/sh\n${first}\nexec ${real} "$@"\n`, { mode: 0o755 });
	return { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` };
}

const RUNNING = KINDS.filter((kind) => kind.runs);

describe.each(RUNNING)("the tree of a folder over $name (#840)", (kind) => {
	it("lists the whole tree", { timeout: 60_000 }, async () => {
		const agent = new FakeFilesAgent();
		const h = await start(kind, { agent });
		mkdirSync(h.local("docs", "deep", "deeper"), { recursive: true });
		mkdirSync(h.local("empty"));
		mkdirSync(h.local("many"));
		writeFileSync(h.local("docs", "report.txt"), "12345");
		utimesSync(h.local("docs", "report.txt"), 1_700_000_000, 1_700_000_000);
		writeFileSync(h.local("docs", "deep", "deeper", "ünï 日本.txt"), "x");
		writeFileSync(h.local(".hidden"), "x");
		writeFileSync(h.local("name.txt"), "without");
		writeFileSync(h.local("\uFEFFname.txt"), "with a mark");
		for (let i = 0; i < 5001; i++) writeFileSync(h.local("many", `f${i}`), "");
		symlinkSync(h.local("docs"), h.local("to-folder"), windowsMachine ? "junction" : "dir");
		let fileLink = true;
		try {
			symlinkSync(h.local("name.txt"), h.local("to-file"), "file");
		} catch {
			// On Windows, making a file link needs a privilege this account may not hold.
			fileLink = false;
		}

		const entries = await entriesOf(h);

		const isOfMany = ({ rel_path }: TreeEntry) => rel_path.startsWith("many/");
		const many = entries.filter(isOfMany);
		const others = entries.filter((entry) => !isOfMany(entry));
		if (process.env.CI !== undefined) expect(fileLink, "a link to a file was made").toBe(true);
		// A link to a file is a file over SSH commands on Windows, which does not tell it.
		const toFile = kind.transport === "exec" && windowsMachine ? "file" : "link";
		expect(kindsOf(others)).toEqual({
			docs: "directory",
			"docs/report.txt": "file",
			"docs/deep": "directory",
			"docs/deep/deeper": "directory",
			"docs/deep/deeper/ünï 日本.txt": "file",
			empty: "directory",
			many: "directory",
			".hidden": "file",
			"name.txt": "file",
			"\uFEFFname.txt": "file",
			"to-folder": "link",
			...(fileLink ? { "to-file": toFile } : {}),
		});
		expect(many.map(({ rel_path }) => rel_path).sort()).toEqual(
			readdirSync(h.local("many"))
				.map((name) => `many/${name}`)
				.sort(),
		);
		expect(many).toHaveLength(5001);
		expect(many.every((entry) => entry.kind === "file")).toBe(true);
		expect(entries.find(({ rel_path }) => rel_path === "docs/report.txt")).toEqual({
			rel_path: "docs/report.txt",
			kind: "file",
			size: 5,
			mtime: "2023-11-14T22:13:20.000Z",
		});
		const seen = new Set<string>();
		for (const { rel_path } of entries) {
			const parent = rel_path.split("/").slice(0, -1).join("/");
			expect(parent === "" || seen.has(parent), rel_path).toBe(true);
			seen.add(rel_path);
		}
		expect(agent.asked).toEqual([]);
	});

	it("goes on past what cannot be read: a folder that cannot be listed", async () => {
		const h = await start(kind);
		mkdirSync(h.local("open"));
		writeFileSync(h.local("open", "a.txt"), "x");
		mkdirSync(h.local("closed"));
		writeFileSync(h.local("closed", "b.txt"), "x");
		restore.push(denyListing(h.local("closed")));
		expect(kindsOf(await entriesOf(h))).toEqual({
			open: "directory",
			"open/a.txt": "file",
			closed: "unreadable PERMISSION_DENIED",
		});
	});

	it("refuses a folder it cannot list, never as an empty one", async () => {
		const h = await start(kind);
		mkdirSync(h.local("closed"));
		restore.push(denyListing(h.local("closed")));
		writeFileSync(h.local("file"), "x");
		mkdirSync(h.local("folder"));
		symlinkSync(h.local("folder"), h.local("link"), windowsMachine ? "junction" : "dir");
		const refusals = [];
		for (const name of ["closed", "file", "link", "missing"]) {
			const response = await ask(h, h.at(name));
			refusals.push([name, response.statusCode, response.json().error?.code]);
		}
		expect(refusals).toEqual([
			["closed", 403, "PERMISSION_DENIED"],
			["file", 409, "NOT_A_DIRECTORY"],
			["link", 409, "LINK_NOT_FOLLOWED"],
			["missing", 404, "NOT_FOUND"],
		]);
	});

	it.skipIf(windowsMachine)("lists what is neither a file nor a folder", async () => {
		const h = await start(kind);
		execFileSync("mkfifo", [h.local("pipe")]);
		expect(kindsOf(await entriesOf(h))).toEqual({ pipe: "other" });
	});

	it("goes on past what cannot be read: a name no request can say", async () => {
		const h = await start(kind);
		writeFileSync(h.local("a\uFFFDb.txt"), "x");
		writeFileSync(h.local("fine.txt"), "x");
		expect(kindsOf(await entriesOf(h))).toEqual({
			"a\uFFFDb.txt": "unreadable UNSUPPORTED_PATH",
			"fine.txt": "file",
		});
	});

	// The mock SFTP server names its files by this machine's own, longer paths, which Linux
	// refuses at that length; PowerShell 5.1 reads none past 260 characters.
	it.skipIf(kind.transport === (windowsMachine ? "exec" : "sftp"))(
		"goes on past what cannot be read: a path of 4,097 characters",
		async () => {
			const h = await start(kind);
			const names: string[] = [];
			while (h.at(...names).length < 3700) names.push("d".repeat(200));
			const folder = h.at(...names);
			// One separator between the folder and the name.
			const long = "n".repeat(4097 - folder.length - 1);
			mkdirSync(h.local(...names), { recursive: true });
			if (!windowsMachine) {
				// Removed from within: Linux refuses its absolute path.
				const top = h.local();
				restore.push(() => execFileSync("rm", ["-rf", names[0] ?? ""], { cwd: top }));
			}
			for (const name of [long.slice(0, 200), "short"]) {
				if (windowsMachine) mkdirSync(h.local(...names, name));
				else execFileSync("mkdir", [name], { cwd: h.local(...names) });
			}
			const last = long.slice(200 + 1);
			const parent = [...names, long.slice(0, 200)];
			expect(h.at(...parent, last)).toHaveLength(4097);
			if (windowsMachine) writeFileSync(h.local(...parent, last), "x");
			else execFileSync("touch", [last], { cwd: h.local(...parent) });

			const kinds = kindsOf(await entriesOf(h));
			const relative = [...parent, last].join("/");
			expect(relative.length).toBeLessThanOrEqual(4096);
			expect(kinds[relative]).toBe("unreadable VALIDATION_ERROR");
			expect(kinds[[...names, "short"].join("/")]).toBe("directory");
		},
	);

	it("fails with its host", { timeout: 30_000 }, async () => {
		if (kind.transport === "local") return;
		let folders = 0;
		const h = await start(kind, {
			sftpServer: {
				before: (request) => {
					if (request === "OPENDIR" && ++folders === 20) harness?.host?.server.drop();
					return undefined;
				},
			},
		});
		for (let i = 0; i < 200; i++) mkdirSync(h.local(`d${i}`));
		const answer = ask(h);
		if (kind.transport === "exec") {
			// Once the host has begun to say what the folders hold.
			await vi.waitFor(
				() => {
					const server = h.host?.server;
					expect(
						(server?.execCommands.length ?? 0) > 3 ||
							server?.running().some((command) => command.sent() > 0),
					).toBe(true);
				},
				{ timeout: 20_000, interval: 5 },
			);
			h.host?.server.drop();
		}
		const response = await answer;
		expect(response.statusCode).toBe(409);
		expect(response.json().error.code).toBe("HOST_NOT_CONNECTED");
	});
});

describe.runIf(windowsMachine)("a name Windows would read as a variable (#840)", () => {
	it.each(RUNNING.filter(({ name }) => !name.includes("POSIX")))(
		"goes on past what cannot be read, over $name",
		async (kind) => {
			const h = await start(kind);
			writeFileSync(h.local("%x%"), "x");
			writeFileSync(h.local("100% done.txt"), "x");
			expect(kindsOf(await entriesOf(h))).toEqual({
				"%x%": "unreadable UNSUPPORTED_PATH",
				"100% done.txt": "file",
			});
			const refused = await h.server.inject({
				method: "GET",
				url: `/api/hosts/${HOST}/files/content?path=${encodeURIComponent(h.at("%x%"))}`,
			});
			expect(refused.json().error.code).toBe("UNSUPPORTED_PATH");
		},
	);
});

describe("entries that change or refuse while a folder is read (#840)", () => {
	it("goes on past what cannot be read: an entry the hub's own system refuses", async () => {
		const h = await start(LOCAL);
		writeFileSync(h.local("refused"), "x");
		writeFileSync(h.local("fine"), "x");
		onLocalLstat({
			refused: () => {
				throw Object.assign(new Error("EACCES"), { code: "EACCES" });
			},
		});
		expect(kindsOf(await entriesOf(h))).toEqual({
			refused: "unreadable PERMISSION_DENIED",
			fine: "file",
		});
	});

	it("leaves out a file and a folder gone from the hub's own system", async () => {
		const h = await start(LOCAL);
		writeFileSync(h.local("gone-file"), "x");
		mkdirSync(h.local("gone-folder"));
		writeFileSync(h.local("fine"), "x");
		let looks = 0;
		onLocalLstat({
			"gone-file": () => rmSync(h.local("gone-file")),
			"gone-folder": () => {
				// Listed with its parent, gone when it is read itself.
				if (++looks === 2) rmSync(h.local("gone-folder"), { recursive: true });
			},
		});
		expect(kindsOf(await entriesOf(h))).toEqual({ fine: "file" });
		expect(looks).toBeGreaterThanOrEqual(2);
	});

	it.each([sftpKind("posix"), sftpKind("windows")])(
		"asks for a type a server left out of its listing, over $name",
		async (kind) => {
			const h = await start(kind, {
				sftpServer: {
					withoutType: (name) =>
						name === "never-typed" ? "always" : name === "typed" ? undefined : "listing",
					before: (request, path) => {
						const name = lastName(path);
						if (request === "LSTAT" && name === "refused") return "EACCES";
						if (request === "LSTAT" && name === "gone-file") rmSync(h.local("gone-file"));
						if (request === "OPENDIR" && name === "gone-folder") {
							rmSync(h.local("gone-folder"), { recursive: true });
						}
						if (request === "OPENDIR" && name === "gone-unsaid") {
							// As Win32-OpenSSH may say it: a failure, and no more.
							rmSync(h.local("gone-unsaid"), { recursive: true });
							return "EIO";
						}
						return undefined;
					},
				},
			});
			for (const name of ["never-typed", "typed", "refused", "gone-file", "asked"]) {
				writeFileSync(h.local(name), "x");
			}
			mkdirSync(h.local("gone-folder"));
			mkdirSync(h.local("gone-unsaid"));
			expect(kindsOf(await entriesOf(h))).toEqual({
				typed: "file",
				asked: "file",
				"never-typed": "unreadable FILE_ACCESS_FAILED",
				refused: "unreadable PERMISSION_DENIED",
			});
		},
	);

	it.skipIf(windowsMachine)("does not say gone what a POSIX shell could not look at", async () => {
		// As for a file gone, or out of reach.
		const h = await start(execKind("posix"), {
			execEnv: statAfter("for a do case $a in *vanished) exit 1;; esac; done"),
		});
		writeFileSync(h.local("vanished"), "x");
		writeFileSync(h.local("fine"), "x");
		mkdirSync(h.local("alone"));
		writeFileSync(h.local("alone", "vanished"), "x");
		expect(kindsOf(await entriesOf(h))).toEqual({
			vanished: "unreadable FILE_ACCESS_FAILED",
			fine: "file",
			alone: "directory",
			"alone/vanished": "unreadable FILE_ACCESS_FAILED",
		});
	});

	it.skipIf(windowsMachine)(
		"counts two names that are no text and read the same over SSH commands",
		async () => {
			const h = await start(execKind("posix"));
			for (const byte of [0xff, 0xfe]) {
				writeFileSync(Buffer.concat([Buffer.from(`${h.local()}/bad`), Buffer.from([byte])]), "x");
			}
			writeFileSync(h.local("fine"), "x");
			const entries = await entriesOf(h);
			expect(
				entries.map(({ rel_path, kind, code }) => `${rel_path} ${kind} ${code ?? ""}`).sort(),
			).toEqual([
				"bad\uFFFD unreadable UNSUPPORTED_PATH",
				"bad\uFFFD unreadable UNSUPPORTED_PATH",
				"fine file ",
			]);
		},
	);
});

describe("what a failure that does not say may mean (#840)", () => {
	const FAILS = new FileAccessError("FILE_ACCESS_FAILED", "it failed");
	const folder = { name: "folder", kind: "directory", size: null, mtime: null } as const;

	it.each([
		["a folder", false, 200],
		["a folder, its host silent", true, 409],
		["the folder asked for, its host silent", true, 409],
		["the folder asked for", false, 502],
	])("%s", async (which, silent, status) => {
		const root = which.startsWith("the folder");
		const h = await start(LOCAL, {
			treeReader: {
				treeFolder: async (dir) => {
					if (root || lastName(dir) === "folder") throw FAILS;
					return [folder];
				},
				answers: async () => !silent,
				close: () => {},
			},
		});
		const response = await ask(h);
		expect(response.statusCode).toBe(status);
		if (status === 200) {
			expect(kindsOf(response.json().entries)).toEqual({ folder: "unreadable FILE_ACCESS_FAILED" });
		} else {
			expect(response.json().error.code).toBe(silent ? "HOST_NOT_CONNECTED" : "FILE_ACCESS_FAILED");
		}
	});

	it("leaves the others when an SFTP server fails one and still answers", async () => {
		const h = await start(sftpKind(machineStyle), {
			sftpServer: {
				exec: false,
				before: (request, path) =>
					request === "OPENDIR" && lastName(path) === "fails" ? "EIO" : undefined,
			},
		});
		mkdirSync(h.local("fails"));
		mkdirSync(h.local("fine"));
		expect(kindsOf(await entriesOf(h))).toEqual({
			fails: "unreadable FILE_ACCESS_FAILED",
			fine: "directory",
		});
	});

	it("does not enter a folder an SFTP server gives no type for: it may be a link", async () => {
		const h = await start(sftpKind(machineStyle), {
			sftpServer: { exec: false, withoutType: () => "always" },
		});
		mkdirSync(h.local("folder"));
		writeFileSync(h.local("folder", "inside"), "x");
		const response = await ask(h, h.at("folder"));
		expect(response.json().error?.code).toBe("FILE_ACCESS_FAILED");
	});

	it("says a refused folder refused, whatever a later look leaves out", async () => {
		const h = await start(sftpKind(machineStyle), {
			sftpServer: {
				before: (request) => (request === "OPENDIR" ? "EACCES" : undefined),
				withoutType: () => "stat",
			},
		});
		const response = await ask(h);
		expect(response.json().error?.code).toBe("PERMISSION_DENIED");
	});

	it("gives no size a server left out", async () => {
		const h = await start(sftpKind(machineStyle), { sftpServer: { withoutSize: () => true } });
		writeFileSync(h.local("f"), "x");
		expect(await entriesOf(h)).toEqual([
			{ rel_path: "f", kind: "file", size: null, mtime: expect.any(String) },
		]);
	});

	it("takes a server's refusal to run a command for an answer, its SFTP silent", async () => {
		const wait = globalThis.setTimeout;
		vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number) =>
			wait(run, ms === 10_000 ? 50 : ms)) as typeof setTimeout);
		const h = await start(sftpKind(machineStyle), {
			sftpServer: {
				exec: false,
				before: (request, path) =>
					request === "REALPATH"
						? new Promise(() => {})
						: request === "OPENDIR" && lastName(path) === "fails"
							? "EIO"
							: undefined,
			},
		});
		mkdirSync(h.local("fails"));
		expect(kindsOf(await entriesOf(h))).toEqual({ fails: "unreadable FILE_ACCESS_FAILED" });
	});

	it.skipIf(windowsMachine)(
		"asks whether the host answers in its turn, one command at a time",
		async () => {
			/** How many commands ran each time another was asked for. */
			const beside: number[] = [];
			const h = await start(execKind("posix"), {
				allowExec: (running) => {
					beside.push(running);
					return running === 0;
				},
				// The folder that holds "cut" alone is cut short.
				rewriteStdout: (stdout) =>
					stdout.includes(Buffer.from("cut/").toString("base64"))
						? stdout.subarray(0, stdout.lastIndexOf("\nZ") + 1)
						: stdout,
			});
			const expected: Record<string, string> = {};
			for (let i = 0; i < 12; i++) {
				mkdirSync(h.local(`d${i}`));
				expected[`d${i}`] = i === 3 ? "unreadable FILE_ACCESS_FAILED" : "directory";
			}
			writeFileSync(h.local("d3", "cut"), "x");
			expect(kindsOf(await entriesOf(h))).toEqual(expected);
			// The folder asked for, the 12 it holds, and the question to the host.
			expect(beside).toEqual(Array(14).fill(0));
		},
	);

	it("keeps a folder a host cannot tell gone from refused", async () => {
		const h = await start(LOCAL, {
			treeReader: {
				treeFolder: async (dir) => {
					if (lastName(dir) === "folder") throw new FileAccessError("NOT_FOUND", "not there");
					return [folder];
				},
				answers: async () => true,
				close: () => {},
			},
		});
		expect(kindsOf(await entriesOf(h))).toEqual({ folder: "unreadable NOT_FOUND" });
	});

	it("goes on over SSH commands when SFTP does not open", async () => {
		const h = await start(execKind(machineStyle), { saysSftp: true });
		mkdirSync(h.local("folder"));
		writeFileSync(h.local("folder", "inside"), "x");
		expect(kindsOf(await entriesOf(h))).toEqual({ folder: "directory", "folder/inside": "file" });
	});

	it("refuses the drives of a Windows host, whatever the hub runs on", async () => {
		const response = await ask(await start(sftpKind("windows")), "/");
		expect([response.statusCode, response.json().error?.code]).toEqual([400, "UNSUPPORTED_PATH"]);
	});
});

describe("what SSH commands print of a folder (#840)", () => {
	/** A Windows host whose PowerShell answers these, one after another. */
	async function answering(replies: (h: ReadHarness) => string[]): Promise<ReadHarness> {
		let left: string[] = [];
		const host = new ExecFileBackend(
			{} as SshClient,
			"windows",
			() => false,
			async () => ({
				stdout: `${WINDOWS_REPLY_MARKER}\n${left.shift()}`,
				stderr: "",
				exitCode: 0,
			}),
		);
		const h = await start(LOCAL, {
			treeReader: {
				treeFolder: (dir) => host.treeFolder(dir),
				answers: async () => true,
				close: () => {},
			},
		});
		left = replies(h);
		return h;
	}
	const b64 = (name: string) => Buffer.from(name, "utf8").toString("base64");

	it("says an entry Windows could not look at, and leaves out a folder that went", async () => {
		const h = await answering(() => [
			`OK\nu - - ${b64("odd")}\nd - 1700000000 ${b64("went")}\nf 3 1700000000 ${b64("fine")}\nZ`,
			"NOT_FOUND",
		]);
		expect(kindsOf(await entriesOf(h))).toEqual({
			odd: "unreadable FILE_ACCESS_FAILED",
			fine: "file",
		});
	});

	it.runIf(windowsMachine)(
		"says an entry PowerShell could not look at, and leaves out a folder that went",
		async () => {
			const host = new ExecFileBackend(
				{} as SshClient,
				"windows",
				() => false,
				async (script) => {
					const broken = script
						.replace("function Ent($e){", "function Ent($e){if($e.Name -eq 'odd'){throw 'no'};")
						.replace("try{$i=", "if($p.EndsWith('went')){[IO.Directory]::Delete($p)};try{$i=");
					const encoded = Buffer.from(broken, "utf16le").toString("base64");
					const { stdout, stderr } = await promisify(execFile)("powershell.exe", [
						"-NoProfile",
						"-NonInteractive",
						"-EncodedCommand",
						encoded,
					]);
					return { stdout, stderr, exitCode: 0 };
				},
			);
			const h = await start(LOCAL, {
				treeReader: {
					treeFolder: (dir) => host.treeFolder(dir),
					answers: async () => true,
					close: () => {},
				},
			});
			writeFileSync(h.local("odd"), "x");
			writeFileSync(h.local("fine"), "x");
			mkdirSync(h.local("went"));
			expect(kindsOf(await entriesOf(h))).toEqual({
				odd: "unreadable FILE_ACCESS_FAILED",
				fine: "file",
			});
		},
	);

	it("measures the whole path of what Windows names", async () => {
		let longest = "";
		const h = await answering((harness) => {
			longest = "n".repeat(4096 - harness.at().length - 1);
			return [`OK\nf 1 1700000000 ${b64(longest)}\nf 1 1700000000 ${b64(`${longest}n`)}\nZ`];
		});
		expect(kindsOf(await entriesOf(h))).toEqual({
			[longest]: "file",
			[`${longest}n`]: "unreadable VALIDATION_ERROR",
		});
	});

	it("refuses an answer cut short, on Windows", async () => {
		const h = await answering(() => [`OK\nf 3 1700000000 ${b64("fine")}`]);
		const response = await ask(h);
		expect(response.json().error?.code).toBe("FILE_ACCESS_FAILED");
	});

	it.skipIf(windowsMachine)("refuses an answer cut short, on POSIX", async () => {
		const h = await start(execKind("posix"), {
			// The hidden entries' group, and nothing of the others.
			rewriteStdout: (stdout) => {
				const end = stdout.indexOf("\nE\n");
				return end === -1 ? stdout : stdout.subarray(0, end + 3);
			},
		});
		writeFileSync(h.local(".hidden"), "x");
		writeFileSync(h.local("seen"), "x");
		const response = await ask(h);
		expect(response.json().error?.code).toBe("FILE_ACCESS_FAILED");
	});
});

describe("folders read at once (#840)", () => {
	// PowerShell runs them all on one channel.
	it.skipIf(windowsMachine)(
		"takes one session of a host without SFTP, whose number it may bound",
		async () => {
			const h = await start(execKind("posix"), { allowExec: (running) => running === 0 });
			for (let i = 0; i < 20; i++) {
				mkdirSync(h.local(`d${i}`));
				writeFileSync(h.local(`d${i}`, "f"), "x");
			}
			const kinds = Object.values(kindsOf(await entriesOf(h)));
			expect(kinds.filter((kind) => kind === "file")).toHaveLength(20);
			expect(kinds.filter((kind) => kind === "directory")).toHaveLength(20);
		},
	);

	it("fails when one fails as another ends", async () => {
		// How many turns after the other the failure comes, the same turn included.
		for (let turns = 0; turns < 12; turns++) {
			let both = (): void => {};
			const reading = new Promise<void>((resolve) => {
				both = resolve;
			});
			let folders = 0;
			const directory = (name: string) =>
				({ name, kind: "directory", size: null, mtime: null }) as const;
			const h = await start(LOCAL, {
				treeReader: {
					treeFolder: async (dir) => {
						if (dir === harness?.at()) return [directory("ends"), directory("lost")];
						if (++folders === 2) both();
						await reading;
						if (lastName(dir) === "lost") {
							throw new FileAccessError("HOST_NOT_CONNECTED", "lost");
						}
						for (let i = 0; i < turns; i++) await Promise.resolve();
						return [];
					},
					answers: async () => true,
					close: () => {},
				},
			});
			expect((await ask(h)).statusCode, `${turns} turns`).toBe(409);
			await h.close();
			harness = null;
		}
	});
});

/** Ask for the tree as a client that `leave`s; `left` once the hub has seen it go. */
async function leavingClient(h: ReadHarness): Promise<{ leave(): void; left: Promise<void> }> {
	await h.server.listen({ port: 0, host: "127.0.0.1" });
	const closed = new Promise<void>((resolve) => {
		h.server.server.once("connection", (socket) => socket.once("close", () => resolve()));
	});
	const { port } = h.server.server.address() as AddressInfo;
	const request = get(`http://127.0.0.1:${port}${treeUrl(h.at())}`);
	request.on("error", () => {});
	return {
		leave: () => request.destroy(),
		left: closed.then(() => new Promise((resolve) => setTimeout(resolve, 50))),
	};
}

describe("a tree nobody waits for, or too large (#840)", () => {
	it.each([LOCAL, sftpKind(machineStyle)])(
		"stops when its client leaves, over $name",
		async (kind) => {
			let folders = 0;
			let leave = (): void => {};
			/** Each folder after the first few waits until the client is seen to have left. */
			let left: Promise<void> = Promise.resolve();
			const listing = async (): Promise<undefined> => {
				if (++folders === 5) leave();
				if (folders >= 5) await left;
				return undefined;
			};
			const h = await start(kind, {
				sftpServer: { before: (request) => (request === "OPENDIR" ? listing() : undefined) },
			});
			for (let i = 0; i < 200; i++) mkdirSync(h.local(`d${i}`));
			if (kind.transport === "local") {
				const readdir = fs.readdir.bind(fs);
				vi.spyOn(fs, "readdir").mockImplementation((async (path: string) => {
					await listing();
					return readdir(path);
				}) as unknown as typeof fs.readdir);
				syncBuiltinESMExports();
			}
			({ leave, left } = await leavingClient(h));
			await left;
			await new Promise((resolve) => setTimeout(resolve, 500));
			// Those being read when it left, and none after: 201 without a stop.
			expect(folders).toBeGreaterThanOrEqual(5);
			expect(folders).toBeLessThanOrEqual(16);
		},
	);

	it("lists no folder its client left before, over SFTP", async () => {
		const asked: string[] = [];
		let leaving: ReturnType<typeof leavingClient> | null = null;
		const h = await start(sftpKind(machineStyle), {
			sftpServer: {
				before: async (request) => {
					asked.push(request);
					const client = await leaving;
					client?.leave();
					await client?.left;
					return undefined;
				},
			},
		});
		leaving = leavingClient(h);
		await (await leaving).left;
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(asked).toEqual(["LSTAT"]);
	});

	it("asks its host nothing more once its client left, the question to a silent one included", async () => {
		const wait = globalThis.setTimeout;
		vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number) =>
			wait(run, ms === 10_000 ? 400 : ms)) as typeof setTimeout);
		let commands = 0;
		let asked = (): void => {};
		const asking = new Promise<void>((resolve) => {
			asked = resolve;
		});
		const h = await start(sftpKind(machineStyle), {
			sftpServer: {
				allowExec: () => {
					commands++;
					return false;
				},
				before: (request, path) => {
					if (request === "REALPATH") {
						asked();
						return new Promise(() => {});
					}
					return request === "OPENDIR" && lastName(path) === "fails" ? "EIO" : undefined;
				},
			},
		});
		mkdirSync(h.local("fails"));
		const client = await leavingClient(h);
		await asking;
		client.leave();
		await client.left;
		await new Promise((resolve) => wait(resolve, 700));
		// The folder's own, tried after SFTP failed it.
		expect(commands).toBe(1);
	});

	it("reads no more of a large folder once its client left, over SFTP", async () => {
		let answers = 0;
		let leaving: ReturnType<typeof leavingClient> | null = null;
		const h = await start(sftpKind(machineStyle), {
			sftpServer: {
				before: async (request) => {
					if (request !== "READDIR") return undefined;
					answers++;
					const client = await leaving;
					client?.leave();
					await client?.left;
					return undefined;
				},
			},
		});
		for (let i = 0; i < 300; i++) writeFileSync(h.local(`f${i}`), "");
		leaving = leavingClient(h);
		await (await leaving).left;
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(answers).toBe(1);
	});

	it("tells the folders still being read that the tree is refused", async () => {
		const directory = (name: string) =>
			({ name, kind: "directory", size: null, mtime: null }) as const;
		let still: AbortSignal | null = null;
		const told: (boolean | undefined)[] = [];
		const h = await start(LOCAL, {
			treeReader: {
				treeFolder: async (dir, { signal }) => {
					if (lastName(dir) === "lost") throw new FileAccessError("HOST_NOT_CONNECTED", "lost");
					if (lastName(dir) !== "slow") return [directory("slow"), directory("lost")];
					still = signal;
					return new Promise<never>(() => {});
				},
				answers: async () => true,
				// Before the answer is sent, whose end would tell them too.
				close: () => told.push(still?.aborted),
			},
		});
		expect((await ask(h)).statusCode).toBe(409);
		expect(told).toEqual([true]);
	});

	it.each([
		["100,000 files", "file", 100_000, 200],
		["100,001 files", "file", 100_001, 413],
		["200,000 entries", "other", 200_000, 200],
		["200,001 entries", "other", 200_001, 413],
	] as const)("takes a tree up to its limits: %s", async (_what, kind, count, status) => {
		const items = Array.from({ length: count }, (_, i) => ({
			name: `${i}`,
			kind,
			size: 1,
			mtime: null,
		}));
		const h = await start(LOCAL, {
			treeReader: { treeFolder: async () => items, answers: async () => true, close: () => {} },
		});
		expect((await ask(h)).statusCode).toBe(status);
	});

	it.skipIf(windowsMachine)(
		"runs no command its client left before, over SSH commands, POSIX",
		async () => {
			let commands = 0;
			let leave = (): void => {};
			const h = await start(execKind("posix"), {
				execEnv: statAfter("sleep 0.2"),
				allowExec: () => {
					if (++commands === 5) leave();
					return true;
				},
			});
			for (let i = 0; i < 20; i++) {
				mkdirSync(h.local(`d${i}`));
				writeFileSync(h.local(`d${i}`, "f"), "x");
			}
			const client = await leavingClient(h);
			leave = client.leave;
			await client.left;
			await new Promise((resolve) => setTimeout(resolve, 1500));
			expect(commands).toBe(5);
		},
	);

	it("takes an answer of just the size allowed, in bytes", async () => {
		const file = (name: string) => ({ name, kind: "file", size: 1, mtime: null }) as const;
		const treeReader = {
			treeFolder: async () => [file("é"), file("日本")],
			answers: async () => true,
			close: () => {},
		};
		const size = async (bytes: number) => {
			const h = await start(LOCAL, { treeReader, treeLimits: { files: 9, entries: 9, bytes } });
			const { statusCode, rawPayload } = await ask(h);
			await h.close();
			harness = null;
			return { statusCode, length: rawPayload.length };
		};
		const whole = (await size(10_000)).length;
		expect((await size(whole)).statusCode).toBe(200);
		expect((await size(whole - 1)).statusCode).toBe(413);
	});

	it("refuses a tree over its limits", async () => {
		const h = await start(LOCAL, { treeLimits: { files: 3, entries: 5, bytes: 1000 } });
		const refused = async () => {
			const response = await ask(h);
			return response.statusCode === 200 ? 200 : [response.statusCode, response.json().error.code];
		};
		for (const name of ["a", "b", "c"]) writeFileSync(h.local(name), "");
		mkdirSync(h.local("d1"));
		mkdirSync(h.local("d2"));
		expect(await refused()).toBe(200);
		writeFileSync(h.local("d2", "fourth"), "");
		rmSync(h.local("d1"), { recursive: true });
		expect(await refused()).toEqual([413, "TOO_MANY_ITEMS"]);
		rmSync(h.local("d2", "fourth"));
		mkdirSync(h.local("d2", "d3", "d4"), { recursive: true });
		expect(await refused()).toEqual([413, "TOO_MANY_ITEMS"]);
		rmSync(h.local("d2", "d3"), { recursive: true });
		expect(await refused()).toBe(200);
		for (const name of ["a", "b"]) rmSync(h.local(name));
		for (const letter of ["x", "y"]) {
			mkdirSync(h.local(letter.repeat(200), letter.repeat(200)), { recursive: true });
		}
		rmSync(h.local("d2"), { recursive: true });
		expect(await refused()).toEqual([413, "TOO_MANY_ITEMS"]);
	});
});
