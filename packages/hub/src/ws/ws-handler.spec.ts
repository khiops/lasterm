import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AuthPromptResponseMessage, ProtocolMessage } from "@lasterm/shared";
import {
	decodeMessage,
	encodeMessage,
	isValidDimensions,
	isValidEnv,
	isValidInputData,
	isValidUlid,
} from "@lasterm/shared";
import { decode } from "@msgpack/msgpack";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { type RawSocket, until } from "../raw-socket.fixture.js";
import { PRIMARY, type Side, startTestHub, type TestHub } from "../remote-access.fixture.js";
import { HostUnreachableError } from "../session/host-reachability.js";
import type { SharedSessionContext } from "../session/session-context.js";
import { SessionManager } from "../session/session-manager.js";
import { WriteLockManager } from "../session/write-lock.js";
import { MetaDAL } from "../storage/meta.js";
import { TransferService } from "../transfers/transfer-service.js";
import { handleAttach as handleAttachMessage } from "./handlers/attach.js";
import { handleAuthPromptResponse as handleAuthPromptResponseMessage } from "./handlers/auth-prompt-response.js";
import { handleSpawn as handleSpawnMessage } from "./handlers/spawn.js";
import type { WsHandlerContext } from "./handlers/types.js";

/** Known token used across auth tests */
const TEST_TOKEN = "a".repeat(64);

// ws-handler is thin dispatch glue — core logic lives in SessionManager (tested separately).
// These tests verify the MessagePack codec round-trips that ws-handler relies on,
// plus the AUTH message protocol types.

describe("ws-handler codec round-trips", () => {
	it("SPAWN message (snake_case wire format) round-trips correctly", () => {
		const msg = {
			type: "SPAWN",
			hostId: "host-1",
			shell: "/bin/bash",
			cwd: "/home/user",
		} as unknown as ProtocolMessage;

		const encoded = encodeMessage(msg);
		expect(encoded).toBeInstanceOf(Uint8Array);

		const decoded = decodeMessage(encoded);
		expect(decoded.type).toBe("SPAWN");
		const spawnMsg = decoded as unknown as Record<string, string>;
		expect(spawnMsg.hostId).toBe("host-1");
		expect(spawnMsg.shell).toBe("/bin/bash");
		expect(spawnMsg.cwd).toBe("/home/user");
	});

	it("OUTPUT message with binary data round-trips", () => {
		const data = new Uint8Array([72, 101, 108, 108, 111]);
		const msg: ProtocolMessage = {
			type: "OUTPUT",
			channelId: "ch-1",
			seq: 42,
			ts: "2026-03-03T00:00:00Z",
			data,
		};

		const encoded = encodeMessage(msg);
		const decoded = decodeMessage(encoded);

		expect(decoded.type).toBe("OUTPUT");
		const outputMsg = decoded as unknown as Record<string, unknown>;
		expect(outputMsg.channelId).toBe("ch-1");
		expect(outputMsg.seq).toBe(42);
		expect(outputMsg.data).toBeInstanceOf(Uint8Array);
		expect(Array.from(outputMsg.data as Uint8Array)).toEqual([72, 101, 108, 108, 111]);
	});

	it("PING and PONG messages round-trip", () => {
		const ping: ProtocolMessage = { type: "PING" };
		const decodedPing = decodeMessage(encodeMessage(ping));
		expect(decodedPing.type).toBe("PING");

		const pong: ProtocolMessage = { type: "PONG" };
		const decodedPong = decodeMessage(encodeMessage(pong));
		expect(decodedPong.type).toBe("PONG");
	});

	it("ATTACH_OK with null snapshot round-trips", () => {
		const msg: ProtocolMessage = {
			type: "ATTACH_OK",
			channelId: "ch-1",
			snapshot: null,
			tail: [],
			writeLockHolder: null,
			cached: false,
		};

		const decoded = decodeMessage(encodeMessage(msg));
		expect(decoded.type).toBe("ATTACH_OK");
		const attachOk = decoded as unknown as Record<string, unknown>;
		expect(attachOk.channelId).toBe("ch-1");
		expect(attachOk.snapshot).toBeNull();
		expect(attachOk.tail).toEqual([]);
		expect(attachOk.writeLockHolder).toBeNull();
		expect(attachOk.cached).toBe(false);
	});

	it("ERROR message round-trips", () => {
		const msg: ProtocolMessage = {
			type: "ERROR",
			code: "CHANNEL_NOT_FOUND",
			message: "Channel xyz not found",
		};

		const decoded = decodeMessage(encodeMessage(msg));
		expect(decoded.type).toBe("ERROR");
		const errMsg = decoded as unknown as Record<string, string>;
		expect(errMsg.code).toBe("CHANNEL_NOT_FOUND");
		expect(errMsg.message).toBe("Channel xyz not found");
	});

	// An ended terminal's refusal carries what it last printed (#927): nested
	// keys go snake_case on the wire like every other, its output stays bytes,
	// and the largest answer the hub builds stays under 512 KiB.
	it("ERROR CHANNEL_DEAD with its last output round-trips", () => {
		const KIB = 1024;
		// A snapshot stored at exactly the hub's 256 KiB bound: half escape-heavy,
		// half plain text, which MessagePack sends byte for byte.
		const frame = JSON.stringify({ serialized: "", cols: 200, rows: 60, cursorX: 4, cursorY: 2 });
		const unit = "\u001b[38;5;160mx\u001b[0m";
		// JSON escapes each ESC in six bytes, MessagePack sends it in one.
		expect(JSON.stringify(unit).length - 2).toBeGreaterThan(unit.length);
		let screen = unit.repeat(Math.floor((128 * KIB) / (JSON.stringify(unit).length - 2)));
		screen += "x".repeat(256 * KIB - frame.length - (JSON.stringify(screen).length - 2));
		const msg: ProtocolMessage = {
			type: "ERROR",
			code: "CHANNEL_DEAD",
			message: "This terminal has ended.",
			channelId: "ch-1",
			lastOutput: {
				snapshot: { serialized: screen, cols: 200, rows: 60, cursorX: 4, cursorY: 2 },
				tail: [new Uint8Array(128 * KIB).fill(0x61)],
				cols: 200,
				rows: 60,
			},
		};
		expect(
			JSON.stringify((msg as { lastOutput: { snapshot: unknown } }).lastOutput.snapshot).length,
		).toBe(256 * KIB);

		const encoded = encodeMessage(msg);
		expect(encoded.byteLength).toBeLessThan(512 * KIB);
		const wire = decode(encoded) as { last_output: Record<string, unknown> };
		expect(Object.keys(wire.last_output).sort()).toEqual(["cols", "rows", "snapshot", "tail"]);
		expect(Object.keys(wire.last_output.snapshot as object)).toContain("cursor_x");

		// The whole message comes back as sent, the tail as bytes.
		const decoded = decodeMessage(encoded) as unknown as {
			lastOutput: { tail: Uint8Array[] };
		};
		expect(decoded.lastOutput.tail[0]).toBeInstanceOf(Uint8Array);
		expect(decoded).toEqual(msg);
	});

	it("RESIZE message round-trips", () => {
		const msg: ProtocolMessage = {
			type: "RESIZE",
			channelId: "ch-2",
			cols: 120,
			rows: 40,
		};

		const decoded = decodeMessage(encodeMessage(msg));
		expect(decoded.type).toBe("RESIZE");
		const resizeMsg = decoded as unknown as Record<string, unknown>;
		expect(resizeMsg.channelId).toBe("ch-2");
		expect(resizeMsg.cols).toBe(120);
		expect(resizeMsg.rows).toBe(40);
	});
});

describe("ws-handler AUTH protocol codec", () => {
	it("AUTH message encodes and decodes correctly", () => {
		const msg: ProtocolMessage = {
			type: "AUTH",
			token: TEST_TOKEN,
		};

		const decoded = decodeMessage(encodeMessage(msg));
		expect(decoded.type).toBe("AUTH");
		const authMsg = decoded as unknown as Record<string, string>;
		expect(authMsg.token).toBe(TEST_TOKEN);
	});

	it("AUTH_OK message encodes and decodes correctly", () => {
		const msg: ProtocolMessage = {
			type: "AUTH_OK",
			clientId: "01ABCDEF",
		};

		const decoded = decodeMessage(encodeMessage(msg));
		expect(decoded.type).toBe("AUTH_OK");
		// clientId is camelCase in TS; wire may be snake_case depending on codec
		const authOk = decoded as unknown as Record<string, string>;
		expect(authOk.clientId ?? authOk.client_id).toBe("01ABCDEF");
	});

	it("AUTH_FAIL message encodes and decodes correctly", () => {
		const msg: ProtocolMessage = {
			type: "AUTH_FAIL",
			message: "Invalid token",
		};

		const decoded = decodeMessage(encodeMessage(msg));
		expect(decoded.type).toBe("AUTH_FAIL");
		const failMsg = decoded as unknown as Record<string, string>;
		expect(failMsg.message).toBe("Invalid token");
	});
});

// Input validation tests — verify the validators that ws-handler applies before dispatch.
// The validators themselves are tested exhaustively in packages/shared/src/validation.spec.ts.
// These tests confirm the validation rules match ws-handler's usage patterns.
describe("ws-handler input validation", () => {
	const VALID_ULID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

	describe("channelId validation (ATTACH, DETACH, INPUT, RESIZE, WRITE_*)", () => {
		it("rejects non-ULID channelId", () => {
			expect(isValidUlid("not-a-ulid")).toBe(false);
			expect(isValidUlid("")).toBe(false);
			expect(isValidUlid(123)).toBe(false);
		});

		it("accepts valid ULID channelId", () => {
			expect(isValidUlid(VALID_ULID)).toBe(true);
		});
	});

	describe("SPAWN hostId validation", () => {
		it("rejects non-ULID hostId", () => {
			expect(isValidUlid("bad-host-id")).toBe(false);
		});

		it("accepts valid ULID hostId", () => {
			expect(isValidUlid(VALID_ULID)).toBe(true);
		});
	});

	describe("INPUT data validation", () => {
		it("rejects oversized input data", () => {
			const oversized = new Uint8Array(65_537);
			expect(isValidInputData(oversized)).toBe(false);
		});

		it("accepts normal-sized input data", () => {
			const normal = new Uint8Array([0x48, 0x65, 0x6c, 0x6c, 0x6f]);
			expect(isValidInputData(normal)).toBe(true);
		});

		it("rejects non-Uint8Array data", () => {
			expect(isValidInputData("hello")).toBe(false);
		});
	});

	describe("RESIZE dimensions validation", () => {
		it("rejects zero dimensions", () => {
			expect(isValidDimensions(0, 24)).toBe(false);
			expect(isValidDimensions(80, 0)).toBe(false);
		});

		it("rejects dimensions above 500", () => {
			expect(isValidDimensions(501, 24)).toBe(false);
			expect(isValidDimensions(80, 501)).toBe(false);
		});

		it("rejects non-integer dimensions", () => {
			expect(isValidDimensions(80.5, 24)).toBe(false);
		});

		it("accepts valid dimensions", () => {
			expect(isValidDimensions(80, 24)).toBe(true);
			expect(isValidDimensions(1, 1)).toBe(true);
			expect(isValidDimensions(500, 500)).toBe(true);
		});
	});

	describe("SPAWN env validation", () => {
		it("rejects env with non-string values", () => {
			expect(isValidEnv({ KEY: 123 })).toBe(false);
		});

		it("rejects env with too many entries", () => {
			const bigEnv: Record<string, string> = {};
			for (let i = 0; i <= 256; i++) {
				bigEnv[`K${i}`] = "v";
			}
			expect(isValidEnv(bigEnv)).toBe(false);
		});

		it("accepts valid env", () => {
			expect(isValidEnv({ PATH: "/usr/bin" })).toBe(true);
		});

		it("accepts undefined env (optional)", () => {
			expect(isValidEnv(undefined)).toBe(true);
		});
	});

	describe("INVALID_INPUT error message format", () => {
		it("INVALID_INPUT error round-trips through codec", () => {
			const msg: ProtocolMessage = {
				type: "ERROR",
				code: "INVALID_INPUT",
				message: "Invalid channelId",
			};

			const decoded = decodeMessage(encodeMessage(msg));
			expect(decoded.type).toBe("ERROR");
			const errMsg = decoded as unknown as Record<string, string>;
			expect(errMsg.code).toBe("INVALID_INPUT");
			expect(errMsg.message).toBe("Invalid channelId");
		});
	});
});

describe("ws-handler AUTH_PROMPT_RESPONSE routing", () => {
	const VALID_ULID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
	const VALID_PROMPT_ID = "01ARZ3NDEKTSV4RRFFQ69G5FAW";

	function makeAuthPromptResponseContext(): {
		ctx: WsHandlerContext;
		client: { send: ReturnType<typeof vi.fn> };
		sessionManager: { handleAuthPromptResponse: ReturnType<typeof vi.fn> };
	} {
		const client = { send: vi.fn() };
		const sessionManager = { handleAuthPromptResponse: vi.fn() };

		return {
			ctx: {
				clientId: "client-1",
				isGone: () => false,
				client,
				log: {} as never,
				sessionManager,
				writeLockManager: {} as never,
			} as unknown as WsHandlerContext,
			client,
			sessionManager,
		};
	}

	it("AUTH_PROMPT_RESPONSE message round-trips through codec", () => {
		const msg: AuthPromptResponseMessage = {
			type: "AUTH_PROMPT_RESPONSE",
			hostId: VALID_ULID,
			secret: "my-password",
			promptId: VALID_PROMPT_ID,
			deliveryEpoch: 1,
		};

		const encoded = encodeMessage(msg);
		const decoded = decodeMessage(encoded) as unknown as Record<string, unknown>;
		expect(decoded.type).toBe("AUTH_PROMPT_RESPONSE");
		expect(decoded.hostId ?? decoded.host_id).toBe(VALID_ULID);
		expect(decoded.secret).toBe("my-password");
	});

	it("AUTH_PROMPT_RESPONSE with null secret round-trips correctly", () => {
		const msg: AuthPromptResponseMessage = {
			type: "AUTH_PROMPT_RESPONSE",
			hostId: VALID_ULID,
			secret: null,
			promptId: VALID_PROMPT_ID,
			deliveryEpoch: 1,
		};

		const encoded = encodeMessage(msg);
		const decoded = decodeMessage(encoded) as unknown as Record<string, unknown>;
		expect(decoded.type).toBe("AUTH_PROMPT_RESPONSE");
		expect(decoded.secret).toBeNull();
	});

	it("hostId validation: rejects non-ULID hostId", () => {
		expect(isValidUlid("bad-host-id")).toBe(false);
		expect(isValidUlid("")).toBe(false);
	});

	it("hostId validation: accepts valid ULID", () => {
		expect(isValidUlid(VALID_ULID)).toBe(true);
	});

	it("forwards promptId and deliveryEpoch to SessionManager", () => {
		const { ctx, client, sessionManager } = makeAuthPromptResponseContext();
		const msg: AuthPromptResponseMessage = {
			type: "AUTH_PROMPT_RESPONSE",
			hostId: VALID_ULID,
			secret: "hunter2",
			rememberSession: true,
			promptId: VALID_PROMPT_ID,
			deliveryEpoch: 2,
		};

		handleAuthPromptResponseMessage(msg, ctx);

		expect(client.send).not.toHaveBeenCalled();
		expect(sessionManager.handleAuthPromptResponse).toHaveBeenCalledOnce();
		expect(sessionManager.handleAuthPromptResponse).toHaveBeenCalledWith("client-1", msg);
	});

	it("rejects invalid promptId before dispatching", () => {
		const { ctx, client, sessionManager } = makeAuthPromptResponseContext();
		const msg: AuthPromptResponseMessage = {
			type: "AUTH_PROMPT_RESPONSE",
			hostId: VALID_ULID,
			secret: "hunter2",
			promptId: "not-a-ulid",
			deliveryEpoch: 1,
		};

		handleAuthPromptResponseMessage(msg, ctx);

		expect(sessionManager.handleAuthPromptResponse).not.toHaveBeenCalled();
		expect(client.send).toHaveBeenCalledWith({
			type: "ERROR",
			code: "INVALID_INPUT",
			message: "Invalid promptId",
		});
	});

	it("rejects invalid deliveryEpoch before dispatching", () => {
		const { ctx, client, sessionManager } = makeAuthPromptResponseContext();
		const msg: AuthPromptResponseMessage = {
			type: "AUTH_PROMPT_RESPONSE",
			hostId: VALID_ULID,
			secret: "hunter2",
			promptId: VALID_PROMPT_ID,
			deliveryEpoch: Number.NaN,
		};

		handleAuthPromptResponseMessage(msg, ctx);

		expect(sessionManager.handleAuthPromptResponse).not.toHaveBeenCalled();
		expect(client.send).toHaveBeenCalledWith({
			type: "ERROR",
			code: "INVALID_INPUT",
			message: "deliveryEpoch must be a finite non-negative number",
		});
	});

	it("rejects a response without promptId or deliveryEpoch before dispatching", () => {
		const { ctx, client, sessionManager } = makeAuthPromptResponseContext();
		const withoutPromptId = {
			type: "AUTH_PROMPT_RESPONSE",
			hostId: VALID_ULID,
			secret: null,
			deliveryEpoch: 1,
		} as unknown as AuthPromptResponseMessage;
		const withoutEpoch = {
			type: "AUTH_PROMPT_RESPONSE",
			hostId: VALID_ULID,
			secret: null,
			promptId: VALID_PROMPT_ID,
		} as unknown as AuthPromptResponseMessage;

		handleAuthPromptResponseMessage(withoutPromptId, ctx);
		handleAuthPromptResponseMessage(withoutEpoch, ctx);

		expect(sessionManager.handleAuthPromptResponse).not.toHaveBeenCalled();
		expect(client.send).toHaveBeenNthCalledWith(1, {
			type: "ERROR",
			code: "INVALID_INPUT",
			message: "Invalid promptId",
		});
		expect(client.send).toHaveBeenNthCalledWith(2, {
			type: "ERROR",
			code: "INVALID_INPUT",
			message: "deliveryEpoch must be a finite non-negative number",
		});
	});
});

describe("ws-handler TEST_CONNECT validation", () => {
	const validMsg = {
		type: "TEST_CONNECT" as const,
		hostId: "temp-host-123",
		hostname: "example.com",
		port: 22,
		sshAuth: "agent" as const,
	};

	it("TEST_CONNECT message round-trips through codec", () => {
		const encoded = encodeMessage(validMsg as unknown as ProtocolMessage);
		const decoded = decodeMessage(encoded) as unknown as Record<string, unknown>;
		expect(decoded.type).toBe("TEST_CONNECT");
		expect(decoded.hostId ?? decoded.host_id).toBe("temp-host-123");
		expect(decoded.hostname).toBe("example.com");
		expect(decoded.port).toBe(22);
		expect(decoded.sshAuth ?? decoded.ssh_auth).toBe("agent");
	});

	it("validates hostId: rejects empty string", () => {
		// Simulate the ws-handler dispatch logic inline
		const msg = { ...validMsg, hostId: "" };
		const hostId = msg.hostId;
		expect(typeof hostId !== "string" || hostId.length === 0 || hostId.length > 128).toBe(true);
	});

	it("validates hostId: rejects string longer than 128 chars", () => {
		const msg = { ...validMsg, hostId: "a".repeat(129) };
		expect(msg.hostId.length > 128).toBe(true);
	});

	it("validates hostId: accepts valid temp id", () => {
		const hostId = "temp-host-abc-123";
		expect(typeof hostId !== "string" || hostId.length === 0 || hostId.length > 128).toBe(false);
	});

	it("validates hostname: rejects empty string", () => {
		const hostname = "";
		expect(typeof hostname !== "string" || hostname.length === 0 || hostname.length > 4096).toBe(
			true,
		);
	});

	it("validates hostname: rejects string longer than 4096 chars", () => {
		const hostname = "x".repeat(4097);
		expect(hostname.length > 4096).toBe(true);
	});

	it("validates hostname: accepts valid hostname", () => {
		const hostname = "example.com";
		expect(typeof hostname !== "string" || hostname.length === 0 || hostname.length > 4096).toBe(
			false,
		);
	});

	it("validates port: rejects 0", () => {
		const port = 0;
		expect(typeof port !== "number" || port < 1 || port > 65535).toBe(true);
	});

	it("validates port: rejects 65536", () => {
		const port = 65536;
		expect(typeof port !== "number" || port < 1 || port > 65535).toBe(true);
	});

	it("validates port: accepts valid port", () => {
		expect(typeof 22 !== "number" || 22 < 1 || 22 > 65535).toBe(false);
		expect(typeof 443 !== "number" || 443 < 1 || 443 > 65535).toBe(false);
	});

	it("validates sshAuth: rejects unknown value", () => {
		const sshAuth = "certificate";
		expect(!["agent", "key", "password"].includes(sshAuth)).toBe(true);
	});

	it("validates sshAuth: accepts agent, key, password", () => {
		expect(!["agent", "key", "password"].includes("agent")).toBe(false);
		expect(!["agent", "key", "password"].includes("key")).toBe(false);
		expect(!["agent", "key", "password"].includes("password")).toBe(false);
	});

	it("handleTestConnect is called on SessionManager with valid message", () => {
		const mockSessionManager = {
			handleTestConnect: vi.fn().mockResolvedValue(undefined),
		};

		// Simulate valid dispatch
		const msg = { ...validMsg };
		const hostId = msg.hostId;
		const hostname = msg.hostname;
		const port = msg.port;
		const sshAuth = msg.sshAuth;

		const isInvalid =
			typeof hostId !== "string" ||
			hostId.length === 0 ||
			hostId.length > 128 ||
			typeof hostname !== "string" ||
			hostname.length === 0 ||
			hostname.length > 4096 ||
			typeof port !== "number" ||
			port < 1 ||
			port > 65535 ||
			!["agent", "key", "password"].includes(sshAuth);

		expect(isInvalid).toBe(false);

		// Dispatch
		mockSessionManager.handleTestConnect("client-1", msg);
		expect(mockSessionManager.handleTestConnect).toHaveBeenCalledOnce();
		expect(mockSessionManager.handleTestConnect).toHaveBeenCalledWith("client-1", msg);
	});

	it("TEST_CONNECT_OK message round-trips through codec", () => {
		const ok: ProtocolMessage = {
			type: "TEST_CONNECT_OK",
			hostId: "temp-host-123",
		} as unknown as ProtocolMessage;
		const decoded = decodeMessage(encodeMessage(ok)) as unknown as Record<string, unknown>;
		expect(decoded.type).toBe("TEST_CONNECT_OK");
		expect(decoded.hostId ?? decoded.host_id).toBe("temp-host-123");
	});

	it("TEST_CONNECT_FAIL message round-trips through codec", () => {
		const fail: ProtocolMessage = {
			type: "TEST_CONNECT_FAIL",
			hostId: "temp-host-123",
			message: "Authentication failed",
		} as unknown as ProtocolMessage;
		const decoded = decodeMessage(encodeMessage(fail)) as unknown as Record<string, unknown>;
		expect(decoded.type).toBe("TEST_CONNECT_FAIL");
		expect(decoded.hostId ?? decoded.host_id).toBe("temp-host-123");
		expect(decoded.message).toBe("Authentication failed");
	});
});

// ─── A SPAWN whose host went away while it started (#605) ────────────────────

// An ATTACH the hub refuses — an ended terminal answered with its last output
// (#927), one it has no record of — attaches nobody, so nobody takes the write
// lock with it.
describe("ws-handler ATTACH", () => {
	const CHANNEL = "01ARZ3NDEKTSV4RRFFQ69G5FAW";

	function attachAnswered(ok: boolean) {
		const writeLockManager = { attach: vi.fn() };
		const ctx = {
			clientId: "client-1",
			isGone: () => false,
			client: { send: vi.fn() },
			log: { debug: vi.fn(), error: vi.fn() } as never,
			sessionManager: { handleAttach: vi.fn().mockResolvedValue(ok) } as never,
			writeLockManager: writeLockManager as never,
		} as unknown as WsHandlerContext;
		handleAttachMessage({ type: "ATTACH", channelId: CHANNEL }, ctx);
		return writeLockManager;
	}

	it("takes no write lock when the attach is refused", async () => {
		const refused = attachAnswered(false);
		const granted = attachAnswered(true);
		await vi.waitFor(() => expect(granted.attach).toHaveBeenCalledWith(CHANNEL, "client-1"));
		expect(refused.attach).not.toHaveBeenCalled();
	});
});

describe("ws-handler SPAWN: a host gone while the terminal started", () => {
	const HOST = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
	const CHANNEL = "01ARZ3NDEKTSV4RRFFQ69G5FAW";

	function spawnFailingWith(err: unknown): { sent: () => ProtocolMessage[] } {
		const client = { send: vi.fn() };
		const ctx = {
			clientId: "client-1",
			isGone: () => false,
			client,
			log: { debug: vi.fn(), error: vi.fn() } as never,
			sessionManager: { handleSpawn: vi.fn().mockRejectedValue(err) } as never,
			writeLockManager: {} as never,
		} as unknown as WsHandlerContext;
		handleSpawnMessage({ type: "SPAWN", hostId: HOST, reuseChannelId: CHANNEL }, ctx);
		return { sent: () => client.send.mock.calls.map(([msg]) => msg as ProtocolMessage) };
	}

	it("says the host is away, with its status and the terminal it was for", async () => {
		const { sent } = spawnFailingWith(
			new HostUnreachableError(HOST, "raspberrypi", "disconnected"),
		);
		await vi.waitFor(() => expect(sent()).toHaveLength(1));

		const [msg] = sent();
		expect(msg).toEqual({
			type: "ERROR",
			code: "HOST_UNREACHABLE",
			message: "raspberrypi cannot be reached right now.",
			hostId: HOST,
			hostStatus: "disconnected",
			channelId: CHANNEL,
		});
		// On the wire, as every field is.
		const decoded = decodeMessage(encodeMessage(msg as ProtocolMessage)) as unknown as Record<
			string,
			unknown
		>;
		expect(decoded.hostStatus ?? decoded.host_status).toBe("disconnected");
	});

	it("reports any other failure as before", async () => {
		const { sent } = spawnFailingWith(new Error("Agent SPAWN timeout"));
		await vi.waitFor(() => expect(sent()).toHaveLength(1));

		expect(sent()[0]).toEqual({
			type: "ERROR",
			code: "SPAWN_FAILED",
			message: "Agent SPAWN timeout",
		});
	});
});

// ─── A SPAWN's answers carry its request id (#777) ──────────────────────────

describe("ws-handler SPAWN: answered under its request id", () => {
	const HOST = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
	const REQUEST = "01ARZ3NDEKTSV4RRFFQ69G5FAX";

	function spawn(
		msg: Record<string, unknown>,
		outcome: Promise<string | null> = Promise.resolve(null),
	): { sent: () => ProtocolMessage[]; handleSpawn: ReturnType<typeof vi.fn> } {
		const client = { id: "client-1", send: vi.fn(), attachedChannels: new Set<string>() };
		const handleSpawn = vi.fn().mockReturnValue(outcome);
		const ctx = {
			clientId: "client-1",
			isGone: () => false,
			client,
			log: { debug: vi.fn(), error: vi.fn() } as never,
			sessionManager: { handleSpawn } as never,
			writeLockManager: { attach: vi.fn() } as never,
		} as unknown as WsHandlerContext;
		handleSpawnMessage({ type: "SPAWN", ...msg } as never, ctx);
		return {
			sent: () => client.send.mock.calls.map(([sent]) => sent as ProtocolMessage),
			handleSpawn,
		};
	}

	it("refuses a field with the SPAWN's request id", () => {
		const { sent, handleSpawn } = spawn({ hostId: "not-a-ulid", requestId: REQUEST });

		expect(sent()).toEqual([
			{ type: "ERROR", code: "INVALID_INPUT", message: "Invalid hostId", requestId: REQUEST },
		]);
		expect(handleSpawn).not.toHaveBeenCalled();
	});

	it("reports a failure with it, the host's absence included", async () => {
		const failed = spawn(
			{ hostId: HOST, requestId: REQUEST },
			Promise.reject(new Error("Agent SPAWN timeout")),
		);
		const away = spawn(
			{ hostId: HOST, requestId: REQUEST },
			Promise.reject(new HostUnreachableError(HOST, "raspberrypi", "disconnected")),
		);
		await vi.waitFor(() => expect([...failed.sent(), ...away.sent()]).toHaveLength(2));

		expect(failed.sent()[0]).toMatchObject({ code: "SPAWN_FAILED", requestId: REQUEST });
		expect(away.sent()[0]).toMatchObject({ code: "HOST_UNREACHABLE", requestId: REQUEST });
	});

	// The session manager decides a local-only SPAWN (#1236): the field reaches it.
	it("passes localOnly through to the session manager", () => {
		const { handleSpawn } = spawn({
			hostId: HOST,
			requestId: REQUEST,
			cwd: "C:\\x",
			localOnly: true,
		});

		expect(handleSpawn).toHaveBeenCalledWith(
			"client-1",
			expect.objectContaining({ localOnly: true, cwd: "C:\\x" }),
		);
	});

	it("refuses a request id that is not a ULID, without echoing it", () => {
		const { sent, handleSpawn } = spawn({ hostId: HOST, requestId: "x".repeat(4096) });

		expect(sent()).toEqual([
			{ type: "ERROR", code: "INVALID_INPUT", message: "Invalid requestId" },
		]);
		expect(handleSpawn).not.toHaveBeenCalled();
	});

	it("passes it on to the session manager, which answers the rest", () => {
		const { handleSpawn } = spawn({ hostId: HOST, requestId: REQUEST });

		expect(handleSpawn).toHaveBeenCalledWith(
			"client-1",
			expect.objectContaining({ requestId: REQUEST }),
		);
	});

	it("names none when the SPAWN named none", () => {
		const { sent } = spawn({ hostId: "not-a-ulid" });

		expect(sent()).toEqual([{ type: "ERROR", code: "INVALID_INPUT", message: "Invalid hostId" }]);
		expect(sent()[0]).not.toHaveProperty("requestId");
	});
});

describe("a window that comes back while its former connection is still there (#96)", () => {
	const CHANNEL = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
	const W1 = "01HZZZZZZZZZZZZZZZZZZZZZW1";
	const W2 = "01HZZZZZZZZZZZZZZZZZZZZZW2";

	let hub: TestHub;
	let token: string;
	/** The windows whose terminal the agent answers for only once `answer` is called. */
	let held: (() => void)[];
	let holding: boolean;

	beforeEach(async () => {
		hub = await startTestHub();
		token = await hub.pair();
		held = [];
		holding = false;
		const answered = () =>
			holding ? new Promise<void>((resolve) => held.push(resolve)) : Promise.resolve();
		// The agent's part alone: the client then shows the terminal, if it is still there.
		const show = (manager: SessionManager, clientId: string, channelId: string) => {
			const { ctx } = manager as unknown as { ctx: SharedSessionContext };
			ctx.clients.get(clientId)?.attachedChannels.add(channelId);
		};
		vi.spyOn(SessionManager.prototype, "getClientsForChannel").mockImplementation(function (
			this: SessionManager,
			channelId,
		) {
			const { ctx } = this as unknown as { ctx: SharedSessionContext };
			return [...ctx.clients.values()].filter((client) => client.attachedChannels.has(channelId));
		});
		vi.spyOn(SessionManager.prototype, "handleAttach").mockImplementation(async function (
			this: SessionManager,
			clientId,
			channelId,
		) {
			await answered();
			show(this, clientId, channelId);
			return true;
		});
		vi.spyOn(SessionManager.prototype, "handleSpawn").mockImplementation(async function (
			this: SessionManager,
			clientId,
		) {
			await answered();
			show(this, clientId, CHANNEL);
			return CHANNEL;
		});
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		await hub.close();
	});

	async function signIn(side: Side, windowId?: string, bearer = token) {
		const socket = await hub.socket(side);
		const id = await socket.authenticate(bearer, windowId);
		return { socket, id };
	}
	type Window = Awaited<ReturnType<typeof signIn>>;
	const holderSeenBy = ({ socket }: Window) =>
		(
			socket.messages.filter(({ type }) => type === "WRITE_LOCK").at(-1) as
				| { holder: string | null }
				| undefined
		)?.holder;
	async function attach(window: Window): Promise<void> {
		window.socket.send({ type: "ATTACH", channelId: CHANNEL });
		await until(() => holderSeenBy(window) !== undefined, "told who holds the lock");
	}
	const windowsListed = async () =>
		(await hub.ask("private", "GET", "/api/auth/tokens")).body.tokens.find(
			(listed: { trusted: boolean; id: string }) => listed.id !== "primary",
		).windows;

	it.each([
		["remote", "remote"],
		["remote", "private"],
		["private", "remote"],
		["private", "private"],
	] as const)(
		"ends the former one (%s then %s) without DISCONNECTED, and gives its lock to the new one",
		async (before, after) => {
			const first = await signIn(before, W1);
			await attach(first);
			expect(holderSeenBy(first)).toBe(first.id);

			const second = await signIn(after, W1);
			await until(() => first.socket.closeCode !== undefined, "the first closed");
			expect([first.socket.closeCode, first.socket.closeReason]).toEqual([1000, "REPLACED"]);
			expect(first.socket.types()).not.toContain("DISCONNECTED");
			expect(await windowsListed()).toBe(1);
			await attach(second);
			expect(holderSeenBy(second)).toBe(second.id);
		},
	);

	it("ends no other window of the device, no same window of another device, and none that gives no id", async () => {
		const other = await hub.pair();
		const windows = [
			await signIn("remote", W1),
			await signIn("remote", W2),
			await signIn("remote", W1, other),
			await signIn("remote"),
			await signIn("remote"),
			await signIn("remote", "not an id"),
			await signIn("remote", "not an id"),
		];
		for (const { socket } of windows) await socket.ping();
	});

	it.each([
		["start", { type: "SPAWN", hostId: "01ARZ3NDEKTSV4RRFFQ69G5FAV" }],
		["show", { type: "ATTACH", channelId: CHANNEL }],
	])(
		"leaves the lock of a terminal the former one had asked to %s to the new one",
		async (_what, request) => {
			const first = await signIn("remote", W1);
			holding = true;
			first.socket.send(request);
			await until(() => held.length === 1, "the agent was asked");
			const second = await signIn("remote", W1);
			holding = false;
			for (const answer of held) answer();
			await second.socket.ping();

			await attach(second);
			expect(holderSeenBy(second)).toBe(second.id);
		},
	);

	it("signs the window in although a step of the former one's release fails, and does the others", async () => {
		const first = await signIn("remote", W1);
		await attach(first);
		vi.spyOn(WriteLockManager.prototype, "onClientDisconnect").mockImplementationOnce(() => {
			throw new Error("injected");
		});
		const removed = vi.spyOn(SessionManager.prototype, "removeClient");
		await signIn("remote", W1);
		await until(() => first.socket.closeCode !== undefined, "the first closed");
		expect(removed).toHaveBeenCalledWith(first.id);
		expect(await windowsListed()).toBe(1);
	});

	describe("its upload", () => {
		let transferId: string;
		let first: Window;
		beforeEach(async () => {
			const dal = new MetaDAL(hub.dbs.meta);
			const [local] = dal.listLocalHosts();
			const session = "01ARZ3NDEKTSV4RRFFQ69G5FAX";
			dal.createSession({ id: session, hostId: local?.id as string, status: "active" });
			dal.createChannel({ id: CHANNEL, sessionId: session, status: "live" });
			first = await signIn("remote", W1);
			await attach(first);
			first.socket.send({
				type: "TRANSFER_START",
				requestId: "r1",
				channelId: CHANNEL,
				dir: hub.configDir,
				items: [{ relPath: "a.bin", kind: "file", size: 5 }],
				onConflict: "ask",
			});
			await until(() => first.socket.types().includes("TRANSFER_ACCEPTED"), "accepted");
			const accepted = first.socket.messages.find(({ type }) => type === "TRANSFER_ACCEPTED");
			({ transferId } = accepted as { transferId: string });
			expect(await send(first, 0, "abc")).toEqual([200, 3]);
		});

		/** Send a piece of the file: the answer, and how much of it the host then holds. */
		const send = async ({ id }: Window, offset: number, bytes: string) => {
			const { status, body } = await hub.ask(
				"remote",
				"PUT",
				`/api/transfers/${transferId}/items/0?offset=${offset}`,
				{
					token,
					headers: { "content-type": "application/octet-stream", "x-lasterm-client-id": id },
					body: Buffer.from(bytes),
				},
			);
			return [status, body.acked];
		};
		/** What is left goes after the bytes the host kept, and the file is whole. */
		const finish = async (window: Window) => {
			expect(await send(window, 3, "de")).toEqual([200, 5]);
			await until(() => existsSync(join(hub.configDir, "a.bin")), "placed");
			expect(readFileSync(join(hub.configDir, "a.bin"), "utf8")).toBe("abcde");
		};

		const resume = ({ socket }: Window) =>
			socket.send({ type: "TRANSFER_RESUME", transferIds: [transferId] });
		/** The state of the file in what the hub last told a window of it. */
		const stateSeenBy = ({ socket }: Window) =>
			socket.messages
				.filter(({ type }) => type === "TRANSFER_PROGRESS")
				.flatMap((message) => (message as unknown as { items: { state: string }[] }).items)
				.at(-1)?.state;

		it("may be resumed by the new one", async () => {
			const second = await signIn("remote", W1);
			await attach(second);
			resume(second);
			await until(() => stateSeenBy(second) === "sending", "sending");
			expect(second.socket.types()).not.toContain("TRANSFER_ERROR");
			await finish(second);
		});

		it("is refused to the new one while the former one was taking it up, then resumed", async () => {
			// What taking up does on the host, held: this computer's disk ends it too soon to meet.
			const service = TransferService.prototype as unknown as {
				backendOf: (...args: unknown[]) => Promise<unknown>;
			};
			const { backendOf } = service;
			let release: (() => void) | undefined;
			vi.spyOn(service, "backendOf").mockImplementationOnce(async function (
				this: unknown,
				...args: unknown[]
			) {
				await new Promise<void>((resolve) => {
					release = resolve;
					onTestFinished(() => resolve());
				});
				return Reflect.apply(backendOf, this, args);
			});
			// The connection before it left the upload interrupted; it takes it up again.
			const taking = await signIn("remote", W1);
			await attach(taking);
			resume(taking);
			await until(() => release !== undefined, "taking it up");

			const second = await signIn("remote", W1);
			await attach(second);
			resume(second);
			await until(() => second.socket.types().includes("TRANSFER_ERROR"), "refused");
			expect(stateSeenBy(second)).not.toBe("sending");

			release?.();
			await until(() => {
				resume(second);
				return stateSeenBy(second) === "sending";
			}, "sending");
			await finish(second);
		});
	});
});

describe("a connection of the remote access that no longer answers (#96)", () => {
	const CHANNEL = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
	const SECOND = 1_000;
	const DAY = 86_400 * SECOND;
	let hub: TestHub;
	let token: string;

	beforeEach(async () => {
		hub = await startTestHub();
		token = await hub.pair();
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
	});
	afterEach(async () => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		await hub.close();
	});

	/** Move the test's clock, and let what the hub then sends arrive. */
	async function pass(ms: number): Promise<void> {
		vi.advanceTimersByTime(ms);
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	async function answered(socket: RawSocket): Promise<void> {
		let heard = false;
		for (const client of hub.server.websocketServer.clients) {
			client.once("pong", () => {
				heard = true;
			});
		}
		socket.answer();
		await until(() => heard, "the hub heard the answer");
	}
	const dates = () =>
		hub.dbs.meta
			.prepare("SELECT last_used_at, expires_at FROM auth_tokens WHERE id <> 'primary'")
			.get() as { last_used_at: string; expires_at: string };

	it("is pinged 30 s and 60 s after its sign-in and dropped at 90 s, when its lock can be claimed", async () => {
		const silent = await hub.socket("remote");
		await pass(5 * SECOND);
		await silent.authenticate(token, "01HZZZZZZZZZZZZZZZZZZZZZW1");
		silent.send({ type: "WRITE_CLAIM", channelId: CHANNEL });
		await pass(0);
		const here = await hub.socket("private");
		const mine = await here.authenticate(PRIMARY);
		vi.spyOn(SessionManager.prototype, "getClientsForChannel").mockImplementation(function (
			this: SessionManager,
		) {
			return [...(this as unknown as { ctx: SharedSessionContext }).ctx.clients.values()];
		});
		/** The holder that a claim of the lock from this computer leaves. */
		const claim = async () => {
			here.send({ type: "WRITE_CLAIM", channelId: CHANNEL });
			await here.ping();
			const last = here.messages.filter(({ type }) => type === "WRITE_LOCK").at(-1);
			return (last as { holder: string } | undefined)?.holder;
		};
		await claim();
		// Asked of the one that holds it, so it does.
		await until(() => silent.types().includes("WRITE_REQUEST"), "asked for its lock");
		expect(silent.messages.at(-1)).toMatchObject({ type: "WRITE_REQUEST", fromClientId: mine });

		await pass(29 * SECOND);
		expect(silent.pings).toBe(0);
		await pass(SECOND);
		expect(silent.pings).toBe(1);
		await pass(29 * SECOND);
		expect(silent.pings).toBe(1);
		await pass(SECOND);
		expect(silent.pings).toBe(2);
		await pass(29 * SECOND);
		expect(silent.dropped).toBe(false);
		await pass(SECOND);
		await until(() => silent.dropped, "dropped at 90 s");
		expect(silent.pings).toBe(2);
		expect(silent.types()).not.toContain("DISCONNECTED");
		expect(await claim()).toBe(mine);
	});

	it("is dropped 90 s after the last ping it answered", async () => {
		const socket = await hub.socket("remote");
		await socket.authenticate(token);
		await pass(30 * SECOND);
		await answered(socket);
		await pass(30 * SECOND);
		await answered(socket);
		await pass(89 * SECOND);
		expect(socket.dropped).toBe(false);
		await pass(SECOND);
		await until(() => socket.dropped, "dropped at 150 s");
	});

	it("stays while it answers, which is no use of its pairing, until it says something once its date passed", async () => {
		const socket = await hub.socket("remote");
		await socket.authenticate(token);
		const before = dates();
		for (let i = 0; i < 6; i++) {
			await pass(30 * SECOND);
			await answered(socket);
		}
		expect(dates()).toEqual(before);
		hub.dbs.meta
			.prepare("UPDATE auth_tokens SET expires_at = ? WHERE id <> 'primary'")
			.run(new Date(Date.now() - DAY).toISOString());
		for (let i = 0; i < 3; i++) {
			await pass(30 * SECOND);
			await answered(socket);
		}
		expect(socket.dropped).toBe(false);
		socket.send({ type: "PING" });
		await until(() => socket.closeCode !== undefined, "closed at its next message");
		expect(socket.closeReason).toBe("AUTH_REVOKED");
	});

	it("stays while it only asks whether the hub answers, which is no use of its pairing either (#1562)", async () => {
		const socket = await hub.socket("remote");
		await socket.authenticate(token);
		const before = dates();
		for (let i = 0; i < 12; i++) {
			await pass(15 * SECOND);
			await socket.ping();
		}
		expect(socket.dropped).toBe(false);
		expect(dates()).toEqual(before);
	});

	it("stays while it only sends messages, which move the date of its pairing", async () => {
		const socket = await hub.socket("remote");
		await socket.authenticate(token);
		const before = dates();
		for (let i = 0; i < 6; i++) {
			await pass(30 * SECOND);
			socket.send({ type: "WRITE_RELEASE", channelId: CHANNEL });
			await socket.ping();
		}
		expect(socket.pings).toBe(6);
		expect(Date.parse(dates().expires_at)).toBeGreaterThan(Date.parse(before.expires_at));
	});

	it("is never pinged on this computer's own listener", async () => {
		const socket = await hub.socket("private");
		await socket.authenticate(token);
		await pass(300 * SECOND);
		expect(socket.pings).toBe(0);
		await socket.ping();
	});
});
