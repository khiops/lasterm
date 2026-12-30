/**
 * Test-only: a WebSocket client that writes its frames itself, over TLS to a hub's private listener
 * or in clear to its remote access (#96). It may leave a message unfinished, and it answers no ping
 * unless told to.
 */
import { connect as netConnect, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { decodeMessage, encodeMessage, type ProtocolMessage } from "@lasterm/shared";

export const BINARY = 0x82;
export const PING = 0x89;
export const PONG = 0x8a;
const CLOSE = 0x88;

const wait = setTimeout;

/**
 * Wait for a condition, on the machine's clock whatever the test made of its own: `vi.waitFor`
 * moves a faked clock at each look.
 */
export async function until(condition: () => boolean, what: string): Promise<void> {
	for (let left = 500; !condition(); left--) {
		if (left === 0) throw new Error(`after 5 s, still not: ${what}`);
		await new Promise((resolve) => wait(resolve, 10));
	}
}

/** The header of a masked client frame of `length` bytes; its mask is zero, so the payload goes as it is. */
export function header(length: number, opcode = BINARY): Buffer {
	const size = length < 126 ? 2 : length < 65_536 ? 4 : 10;
	const head = Buffer.alloc(size + 4);
	head[0] = opcode;
	head[1] = 0x80 | (size === 2 ? length : size === 4 ? 126 : 127);
	if (size === 4) head.writeUInt16BE(length, 2);
	if (size === 10) head.writeBigUInt64BE(BigInt(length), 2);
	return head;
}

export class RawSocket {
	readonly messages: ProtocolMessage[] = [];
	/** The code of the hub's close frame; null for one without a code, undefined until one comes. */
	closeCode: number | null | undefined;
	closeReason = "";
	/** How many of its WebSocket pings the hub answered. */
	pongs = 0;
	/** How many pings the hub sent. */
	pings = 0;
	/** The connection itself has ended. */
	dropped = false;
	private buffer: Buffer = Buffer.alloc(0);

	private constructor(private readonly socket: Socket) {
		socket.on("data", (chunk: Buffer) => this.read(chunk));
		socket.on("close", () => {
			this.dropped = true;
		});
		// The hub may drop the connection while this client still writes.
		socket.on("error", () => {});
	}

	/** Open a WebSocket on 127.0.0.1: over TLS, or in clear with `plain`. */
	static async open(port: number, plain = false): Promise<RawSocket> {
		const socket = plain
			? netConnect({ host: "127.0.0.1", port })
			: tlsConnect({ host: "127.0.0.1", port, rejectUnauthorized: false });
		socket.write(
			`GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${Buffer.alloc(16).toString("base64")}\r\n\r\n`,
		);
		await new Promise<void>((resolve, reject) => {
			socket.once("error", reject);
			socket.once("data", (answer: Buffer) => {
				socket.off("error", reject);
				if (answer.toString().startsWith("HTTP/1.1 101")) resolve();
				else {
					socket.destroy();
					reject(new Error(answer.toString()));
				}
			});
		});
		return new RawSocket(socket);
	}

	write(bytes: Uint8Array): void {
		this.socket.write(bytes);
	}

	send(message: object): void {
		const payload = encodeMessage(message as ProtocolMessage);
		this.write(header(payload.byteLength));
		this.write(payload);
	}

	/** Answer the hub's pings so far, as a browser does by itself. */
	answer(): void {
		this.write(header(0, PONG));
	}

	types(): string[] {
		return this.messages.map((message) => message.type);
	}

	async authenticate(token: string, windowId?: string): Promise<string> {
		this.send({ type: "AUTH", token, ...(windowId !== undefined && { windowId }) });
		await until(() => this.types().includes("AUTH_OK"), "signed in");
		return (this.messages.find(({ type }) => type === "AUTH_OK") as { clientId: string }).clientId;
	}

	async ping(): Promise<void> {
		const pongs = this.types().filter((type) => type === "PONG").length;
		this.send({ type: "PING" });
		await until(
			() => this.types().filter((type) => type === "PONG").length === pongs + 1,
			"answered",
		);
	}

	destroy(): void {
		this.socket.destroy();
	}

	private read(chunk: Buffer): void {
		this.buffer = Buffer.concat([this.buffer, chunk]);
		while (this.buffer.length >= 2) {
			const short = (this.buffer[1] as number) & 0x7f;
			const start = short === 126 ? 4 : short === 127 ? 10 : 2;
			if (this.buffer.length < start) return;
			const length =
				short === 126
					? this.buffer.readUInt16BE(2)
					: short === 127
						? Number(this.buffer.readBigUInt64BE(2))
						: short;
			if (this.buffer.length < start + length) return;
			const opcode = this.buffer[0];
			const payload = this.buffer.subarray(start, start + length);
			this.buffer = this.buffer.subarray(start + length);
			if (opcode === BINARY) this.messages.push(decodeMessage(new Uint8Array(payload)));
			if (opcode === PONG) this.pongs++;
			if (opcode === PING) this.pings++;
			if (opcode === CLOSE) {
				this.closeCode = length >= 2 ? payload.readUInt16BE(0) : null;
				this.closeReason = payload.subarray(2).toString();
			}
		}
	}
}
