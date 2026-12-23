/**
 * Test-only: a host whose logs a hub downloads (#1339). Its SSH server runs what
 * it is asked, the agent's own program included, which exports real files; the
 * agent the hub talks to is imitated, so that a spec says what its HELLO holds.
 */
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { delimiter, join } from "node:path";
import type { Duplex } from "node:stream";
import { crc32, inflateRawSync } from "node:zlib";
import type { Host } from "@lasterm/shared";
import type { ServerChannel } from "ssh2";
import { cargoTargetDir } from "../cargo-target-dir.js";
import {
	type AgentOptions,
	FakeAgent,
	HOST_KEY,
	type TestHub,
	TOKEN,
} from "../logging/log-detail.fixture.js";
import { startSftpServer } from "../session/sftp-server.fixture.js";
import { makeTempDir, removeTempDir } from "../temp-dir.fixture.js";

const windows = process.platform === "win32";
const PROGRAM = `lasterm-agent${windows ? ".exe" : ""}`;

/** What a command asks for: on Windows, its program and arguments travel as Base64. */
export function plainCommand(command: string): string {
	const encoded = /-EncodedCommand (\S+)/.exec(command)?.[1];
	if (encoded === undefined) return command;
	return Buffer.from(encoded, "base64")
		.toString("utf16le")
		.replace(/\[Text\.Encoding\][^']*'([^']*)'\)\)/g, (_all, text: string) =>
			Buffer.from(text, "base64").toString("utf8"),
		);
}

export interface LogHostOptions {
	/** What the account's shell prints before every command. */
	prelude?: string;
	/** Answers an export in the program's place, when it returns true. */
	export?: (stream: ServerChannel) => boolean;
	agent?: AgentOptions;
}

export class LogHost {
	readonly agents: FakeAgent[] = [];
	/** The exports the hub asked for, as `plainCommand` reads them. */
	readonly exports: string[] = [];
	/** The folder its agent names in HELLO. */
	readonly logsDir: string;
	/** The program at the path the hub deployed to: a copy, which a spec may replace. */
	readonly program: string;

	private constructor(
		readonly dir: string,
		readonly options: LogHostOptions & { agent: AgentOptions },
		readonly server: Awaited<ReturnType<typeof startSftpServer>>,
	) {
		this.logsDir = join(dir, "told");
		this.program = join(dir, "bin", PROGRAM);
	}

	static async start(options: LogHostOptions = {}): Promise<LogHost> {
		const dir = makeTempDir("lasterm-log-host-");
		mkdirSync(join(dir, "bin"));
		copyFileSync(join(cargoTargetDir(), "release", PROGRAM), join(dir, "bin", PROGRAM));
		const state = join(dir, "state");
		mkdirSync(state);
		const env: NodeJS.ProcessEnv = { ...process.env, LOCALAPPDATA: state, XDG_STATE_HOME: state };
		const PATH = Object.keys(env).find((name) => name.toUpperCase() === "PATH") ?? "PATH";
		env[PATH] = `${join(dir, "bin")}${delimiter}${env[PATH] ?? ""}`;
		const held: { host?: LogHost } = {};
		const settings = { ...options, agent: { logsDir: join(dir, "told"), ...options.agent } };
		const server = await startSftpServer({
			sftp: false,
			hostKey: HOST_KEY,
			acceptKeys: true,
			execEnv: env,
			execCwd: dir,
			...(windows && { shell: "cmd" as const }),
			...(options.prelude !== undefined && { prelude: options.prelude }),
			answer: (command, stream) => held.host?.answer(plainCommand(command), stream) ?? false,
		});
		held.host = new LogHost(dir, settings, server);
		return held.host;
	}

	private answer(command: string, stream: ServerChannel): boolean {
		if (command.includes("--stdio") || command.includes("--attach")) {
			this.agents.push(new FakeAgent(stream as unknown as Duplex, this.options.agent));
			return true;
		}
		if (!command.includes("--export-logs")) return false;
		this.exports.push(command);
		return this.options.export?.(stream) ?? false;
	}

	/** Where its program looks by itself on `channel`. */
	usualDir(channel: "release" | "dev"): string {
		return join(this.dir, "state", channel === "dev" ? "lasterm-dev" : "lasterm", "logs");
	}

	/** Write `files` in `folder`, the one its agent names by default. */
	write(files: Record<string, string | Buffer>, folder = this.logsDir): void {
		mkdirSync(folder, { recursive: true });
		for (const [name, bytes] of Object.entries(files)) writeFileSync(join(folder, name), bytes);
	}

	/** Its exports still running. */
	exporting(): { sent: () => number; kill: () => void }[] {
		return this.server
			.running()
			.filter(({ command }) => plainCommand(command).includes("--export-logs"));
	}

	async close(): Promise<void> {
		await this.server.close();
		await removeTempDir(this.dir);
	}
}

/** The program's output for `files`, up to its last mark unless `cut`. */
export function exportOf(files: [string, string][], { cut = false } = {}): Buffer {
	const records = files.map(([name, text]) => `file ${name}\ndata ${text.length}\n${text}`);
	return Buffer.from(`\0lasterm-export-logs 1\n${records.join("")}${cut ? "" : "end\n"}`);
}

/** Lines of random hexadecimal, which deflates to about half. */
export function hexLines(bytes: number, random: (size: number) => Buffer): Buffer {
	const lines: string[] = [];
	const text = random(Math.floor(bytes / 2)).toString("hex");
	for (let at = 0; at < text.length; at += 999) lines.push(text.slice(at, at + 999));
	return Buffer.from(`${lines.join("\n")}\n`);
}

/** The files of a whole ZIP, read from its directory; throws for anything else. */
export function readZip(zip: Buffer): Record<string, string> {
	const end = zip.length - 22;
	if (end < 0 || zip.readUInt32LE(end) !== 0x06054b50) throw new Error("not a whole ZIP");
	const count = zip.readUInt16LE(end + 10);
	let at = zip.readUInt32LE(end + 16);
	if (at + zip.readUInt32LE(end + 12) !== end) throw new Error("its directory is elsewhere");
	const files: Record<string, string> = {};
	for (let index = 0; index < count; index++) {
		if (zip.readUInt32LE(at) !== 0x02014b50) throw new Error("no directory entry");
		const nameLength = zip.readUInt16LE(at + 28);
		const name = zip.toString("utf8", at + 46, at + 46 + nameLength);
		const compressed = zip.readUInt32LE(at + 20);
		const local = zip.readUInt32LE(at + 42);
		if (zip.readUInt32LE(local) !== 0x04034b50) throw new Error("no local header");
		const start = local + 30 + zip.readUInt16LE(local + 26);
		// What a reader of the stream goes by says the same as the directory.
		if (zip.readUInt16LE(at + 10) !== 8 || (zip.readUInt16LE(at + 8) & 8) === 0) {
			throw new Error(`${name}: not deflated, or with no descriptor`);
		}
		const said = [zip.subarray(local + 6, local + 10), zip.toString("utf8", local + 30, start)];
		if (!zip.subarray(at + 8, at + 12).equals(said[0] as Buffer) || said[1] !== name) {
			throw new Error(`${name}: its local header differs`);
		}
		if (
			zip.readUInt32LE(start + compressed) !== 0x08074b50 ||
			!zip
				.subarray(start + compressed + 4, start + compressed + 16)
				.equals(zip.subarray(at + 16, at + 28))
		) {
			throw new Error(`${name}: its descriptor differs`);
		}
		const bytes = inflateRawSync(zip.subarray(start, start + compressed));
		if (crc32(bytes) !== zip.readUInt32LE(at + 16)) throw new Error(`${name}: checksum`);
		if (bytes.length !== zip.readUInt32LE(at + 24)) throw new Error(`${name}: size`);
		if (name in files) throw new Error(`${name}: twice`);
		files[name] = bytes.toString("latin1");
		at += 46 + nameLength;
	}
	if (at !== end) throw new Error("something after the directory");
	return files;
}

/** A request over a real connection, whose answer is read only when asked. */
export interface Download {
	readonly status: number;
	readonly headers: Record<string, unknown>;
	/** Read one piece, then stop reading again. */
	some(): Promise<Buffer>;
	/** Read what is left; `whole` is whether the response reached its end. All bytes received are in `bytes`. */
	rest(): Promise<{ bytes: Buffer; whole: boolean }>;
	/** Leave, without a word. */
	leave(): void;
}

const ports = new WeakMap<TestHub, Promise<number>>();

function portOf(hub: TestHub): Promise<number> {
	let port = ports.get(hub);
	if (port === undefined) {
		port = hub.server
			.listen({ port: 0, host: "127.0.0.1" })
			.then(() => (hub.server.server.address() as AddressInfo).port);
		ports.set(hub, port);
	}
	return port;
}

/** Ask for a machine's archive; `asked` leaves before the answer. */
export async function download(
	hub: TestHub,
	machine: string,
): Promise<{ answer: Promise<Download>; leave(): void }> {
	const port = await portOf(hub);
	const request = https.get({
		port,
		host: "127.0.0.1",
		path: `/api/logs/machines/${machine}/content`,
		headers: { authorization: `Bearer ${TOKEN}` },
		rejectUnauthorized: false,
		agent: false,
	});
	const answer = new Promise<Download>((resolve, reject) => {
		request.on("error", reject);
		request.on("response", (response) => {
			const got: Buffer[] = [];
			response.on("error", () => {});
			resolve({
				status: response.statusCode ?? 0,
				headers: response.headers,
				some: () =>
					new Promise((done) => {
						response.once("data", (chunk: Buffer) => {
							response.pause();
							got.push(chunk);
							done(chunk);
						});
						response.resume();
					}),
				rest: () =>
					new Promise((done) => {
						response.on("data", (chunk: Buffer) => got.push(chunk));
						const over = () => done({ bytes: Buffer.concat(got), whole: response.complete });
						if (response.closed) over();
						else response.once("close", over);
						response.resume();
					}),
				leave: () => request.destroy(),
			});
		});
	});
	answer.catch(() => {});
	return { answer, leave: () => request.destroy() };
}

export const contentUrl = (machine: string): string => `/api/logs/machines/${machine}/content`;
export const ticketUrl = (machine: string): string => `/api/logs/machines/${machine}/ticket`;

/** A host the hub knows and is connected to. */
export async function connected(hub: TestHub, label: string, host: LogHost): Promise<Host> {
	const entry = await hub.addHost(label, host.server.port);
	await hub.connect(entry, host);
	return entry;
}
