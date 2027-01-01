import { ref, shallowRef } from "vue";
import { askHub } from "../utils/ask-hub.js";
import { runtimeDiagnostic } from "../utils/runtime-error.js";

/** The remote access, as `GET /api/access` gives it (PROTOCOL.md). */
export interface RemoteAccess {
	/** Each setting as the hub keeps it; a wrong one of config.toml as text. */
	enabled: boolean | string;
	address: string | null;
	port: number | string;
	state: "off" | "open" | "blocked";
	reason:
		| null
		| { code: "INVALID_SETTING"; field: string; message: string }
		| { code: "PORT_UNAVAILABLE"; message: string };
	/** False for a page that came through the remote access itself. */
	may_change: boolean;
}

export type RemoteAccessUpdate =
	| { enabled: false }
	| { enabled: true; address: string; port: number | string };

/** Why a change was not made, or, `unconfirmed`, may have been: nothing answered. */
export type RemoteAccessFailure =
	| { kind: "address" | "port" | "failed" | "unconfirmed"; detail: string }
	| { kind: "file" };

/** The routes of the access write their refusals as `{ error, message }`. */
async function refusedBecause(
	response: Response,
): Promise<{ code?: unknown; field?: unknown; message: string }> {
	let said: { error?: unknown; field?: unknown; message?: unknown } = {};
	try {
		said = (await response.json()) as typeof said;
	} catch {
		// No body, or not JSON: the status says it.
	}
	const nested = said.error as { message?: unknown } | undefined;
	const message = [said.message, nested?.message].find((one) => typeof one === "string");
	return {
		code: said.error,
		field: said.field,
		message: typeof message === "string" ? message : `The hub answered ${response.status}.`,
	};
}

/** Read the access once; rejects with the hub's reason. */
export function readRemoteAccess(giveUp = new AbortController()): Promise<RemoteAccess> {
	return askHub(
		"/api/access",
		"GET",
		async (response) => {
			if (!response.ok) throw new Error((await refusedBecause(response)).message);
			return (await response.json()) as RemoteAccess;
		},
		{ giveUp },
	);
}

/**
 * The remote access as a page shows and changes it (#96). A reading asked for before a change was
 * answered never replaces what that answer said: it is given up when the change is sent, and none
 * starts until then.
 */
export function useRemoteAccess() {
	/** Null until the hub gave it. */
	const access = shallowRef<RemoteAccess | null>(null);
	const readError = ref<string | null>(null);
	let saving = false;
	let reading: AbortController | null = null;

	async function read(): Promise<void> {
		if (reading !== null || saving) return;
		const mine = new AbortController();
		reading = mine;
		let answer: RemoteAccess | null = null;
		let failure: string | null = null;
		try {
			answer = await readRemoteAccess(mine);
		} catch (error) {
			failure = runtimeDiagnostic(error).detail ?? "";
		}
		if (reading !== mine) return;
		reading = null;
		readError.value = failure;
		if (answer !== null) access.value = answer;
	}

	function giveUpReading(): void {
		reading?.abort();
		reading = null;
	}

	/** Send a change and show the state answered; null once it is made. */
	async function save(update: RemoteAccessUpdate): Promise<RemoteAccessFailure | null> {
		giveUpReading();
		saving = true;
		try {
			return await askHub(
				"/api/access",
				"PUT",
				async (response): Promise<RemoteAccessFailure | null> => {
					if (response.ok) {
						access.value = (await response.json()) as RemoteAccess;
						readError.value = null;
						return null;
					}
					const { code, field, message } = await refusedBecause(response);
					if (code === "CONFIG_FILE_DAMAGED") return { kind: "file" };
					return {
						kind:
							code === "INVALID_ACCESS" && (field === "address" || field === "port")
								? field
								: "failed",
						detail: message,
					};
				},
				{ body: update },
			);
		} catch (error) {
			return { kind: "unconfirmed", detail: runtimeDiagnostic(error).detail ?? "" };
		} finally {
			saving = false;
		}
	}

	return { access, readError, read, giveUpReading, save };
}
