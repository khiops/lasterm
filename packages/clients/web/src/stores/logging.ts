import { toCamelCase } from "@lasterm/shared";
import { defineStore } from "pinia";
import { ref, shallowRef } from "vue";
import { hubRefusal } from "../utils/hub-answer.js";
import { hubFetch } from "../utils/hub-fetch.js";
import { hubBaseUrl } from "../utils/hub-url.js";
import { runtimeDiagnostic } from "../utils/runtime-error.js";
import { useAuthStore } from "./auth.js";

/** The hub's own computer, among the machines. The others are remote hosts, by id. */
export const LOCAL_MACHINE = "local";

/** One machine, as `GET /api/logging` gives it (PROTOCOL.md § 6). */
export interface MachineLogging {
	id: string;
	on: boolean;
	/** The text its row shows, chosen by the hub. */
	state: "not_connected" | "older_agent" | "until" | "no_end" | "exception" | "ended" | null;
	/** ISO 8601: its end while it is on, when it ended for `ended`. */
	date: string | null;
	agentConnected: boolean;
	logsDir: string | null;
}

export interface LoggingState {
	/** The level config.toml gave when Lasterm started, when it asks for detail. */
	byHand: "debug" | "trace" | null;
	machines: MachineLogging[];
}

/**
 * Detailed logging, as the hub says it is (#1339). Nothing is decided here: each
 * answer of the hub is its whole state, and it is read again whenever the hub says
 * it changed, for as long as a page shows it.
 */
export const useLoggingStore = defineStore("logging", () => {
	const state = shallowRef<LoggingState | null>(null);
	/** Why the last read, or the last switch, did not go through. */
	const readError = ref<string | null>(null);
	const switchError = ref<string | null>(null);

	let shownBy = 0;
	/** The requests, in the order they were sent, and the one `state` comes from. */
	let sent = 0;
	let shown = 0;
	/** The last switch asked for: the only one whose refusal is still of use. */
	let lastSwitch = 0;

	/**
	 * Send one request and show its answer, unless one sent later was shown first.
	 * A change the hub makes after answering is told to every window, so a request
	 * sent later always follows, and the page ends on the latest state.
	 */
	async function ask(
		path: string,
		init?: { method: string; body: string },
	): Promise<string | null> {
		const turn = ++sent;
		try {
			const response = await hubFetch(`${hubBaseUrl()}/api/logging${path}`, {
				...init,
				headers: {
					Authorization: `Bearer ${useAuthStore().token ?? ""}`,
					...(init ? { "Content-Type": "application/json" } : {}),
				},
			});
			if (!response.ok) return (await hubRefusal(response)).message;
			const answer = toCamelCase(await response.json()) as LoggingState;
			if (turn > shown) {
				shown = turn;
				state.value = answer;
				readError.value = null;
			}
			return null;
		} catch (error) {
			return runtimeDiagnostic(error).detail ?? "";
		}
	}

	async function read(): Promise<void> {
		const turn = sent + 1;
		const failure = await ask("");
		if (failure === null || turn <= shown) return;
		// Nor an older state over the failure, as if it had been read since.
		shown = turn;
		readError.value = failure;
	}

	/** Turn one machine on or off, or every one. True once the hub did it. */
	async function turn(on: boolean, machine?: string): Promise<boolean> {
		switchError.value = null;
		const asked = ++lastSwitch;
		const failure = await ask(
			machine === undefined ? "" : `/machines/${encodeURIComponent(machine)}`,
			{ method: "PUT", body: JSON.stringify({ on }) },
		);
		if (asked === lastSwitch) switchError.value = failure;
		return failure === null;
	}

	/** A page shows the state from now on, until `hide`. */
	function show(): void {
		shownBy++;
		void read();
	}

	function hide(): void {
		shownBy--;
		if (shownBy > 0) return;
		// No answer still on its way is shown: the next page reads its own.
		shown = ++sent;
		lastSwitch++;
		state.value = null;
		readError.value = null;
		switchError.value = null;
	}

	/** The hub said it changed, or the connection that would have said so is back. */
	function changed(): void {
		if (shownBy > 0) void read();
	}

	return { state, readError, switchError, read, turn, show, hide, changed };
});
