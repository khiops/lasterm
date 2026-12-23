import { toCamelCase } from "@lasterm/shared";
import { defineStore } from "pinia";
import { ref, shallowRef } from "vue";
import { downloadMachineLogs } from "../utils/host-download.js";
import { hubRefusal } from "../utils/hub-answer.js";
import { hubFetch } from "../utils/hub-fetch.js";
import { hubBaseUrl } from "../utils/hub-url.js";
import { runtimeDiagnostic } from "../utils/runtime-error.js";
import { useAuthStore } from "./auth.js";

/** The hub's own computer, among the machines. The others are remote hosts, by id. */
export const LOCAL_MACHINE = "local";

/** The key of `switchErrors` for what was asked of every machine. */
export const EVERY_MACHINE = "";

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
 *
 * One request at a time, in the order asked: each answer is then newer than the one
 * shown, and the page ends on the latest state.
 */
export const useLoggingStore = defineStore("logging", () => {
	const state = shallowRef<LoggingState | null>(null);
	/** Why the last read did not go through, until an answer is shown. */
	const readError = ref<string | null>(null);
	/** By machine, or under `EVERY_MACHINE` for a switch of them all. */
	const switchErrors = ref<Readonly<Record<string, string>>>({});

	let shownBy = 0;
	/** How often the last page closed: what was asked before shows nothing after. */
	let closed = 0;
	/** The last request asked for. It never rejects, so the next one always gets its turn. */
	let last: Promise<unknown> = Promise.resolve();
	/** A read waits its turn: it will see every change made until it is sent. */
	let readWaits = false;
	/** The last switch asked of each machine: the only one whose refusal is still of use. */
	const lastSwitch = new Map<string, { on: boolean }>();

	/** Whether the hub's state is the one a switch asked for. */
	function isDone({ byHand, machines }: LoggingState, target: string, on: boolean): boolean {
		if (target !== EVERY_MACHINE) return machines.every((m) => m.id !== target || m.on === on);
		return machines.every((m) => m.on === on) && (on || byHand === null);
	}

	function forgetError(target: string): void {
		const { [target]: _, ...others } = switchErrors.value;
		switchErrors.value = others;
	}

	/** Send one request and show its answer. Null, or why there is none. */
	async function send(
		page: number,
		path = "",
		init?: { method: string; body: string },
	): Promise<string | null> {
		try {
			const response = await hubFetch(`${hubBaseUrl()}/api/logging${path}`, {
				...init,
				headers: {
					Authorization: `Bearer ${useAuthStore().token ?? ""}`,
					...(init ? { "Content-Type": "application/json" } : {}),
				},
				// One left unanswered would hold up all the others. This is the browser's
				// limit: the desktop's relay has its own, 25 s.
				signal: AbortSignal.timeout(27_000),
			});
			if (!response.ok) return (await hubRefusal(response)).message;
			const answer = toCamelCase(await response.json()) as LoggingState;
			if (page === closed) {
				state.value = answer;
				readError.value = null;
				// A switch whose answer was lost may have been done all the same.
				for (const [target, { on }] of lastSwitch) {
					if (isDone(answer, target, on)) forgetError(target);
				}
			}
			return null;
		} catch (error) {
			return runtimeDiagnostic(error).detail ?? "";
		}
	}

	function read(): void {
		if (readWaits) return;
		readWaits = true;
		const page = closed;
		last = last.then(async () => {
			if (page !== closed) return;
			readWaits = false;
			const failure = await send(page);
			if (failure !== null && page === closed) readError.value = failure;
		});
	}

	/** Turn one machine on or off, or every one. True once the hub did it. */
	async function turn(on: boolean, machine?: string): Promise<boolean> {
		const target = machine ?? EVERY_MACHINE;
		if (target === EVERY_MACHINE) {
			lastSwitch.clear();
			switchErrors.value = {};
		} else {
			forgetError(target);
		}
		const asked = { on };
		lastSwitch.set(target, asked);
		const page = closed;
		const path = machine === undefined ? "" : `/machines/${encodeURIComponent(machine)}`;
		const answered = last.then(() =>
			send(page, path, { method: "PUT", body: JSON.stringify({ on }) }),
		);
		last = answered;
		const failure = await answered;
		if (failure !== null && lastSwitch.get(target) === asked) {
			switchErrors.value = { ...switchErrors.value, [target]: failure };
			read();
		}
		return failure === null;
	}

	/** A page shows the state from now on, until `hide`. */
	function show(): void {
		shownBy++;
		read();
	}

	function hide(): void {
		shownBy--;
		if (shownBy > 0) return;
		closed++;
		readWaits = false;
		lastSwitch.clear();
		state.value = null;
		readError.value = null;
		switchErrors.value = {};
	}

	/** The hub said it changed, or the connection that would have said so is back. */
	function changed(): void {
		if (shownBy > 0) read();
	}

	// ─── The logs of a machine as one ZIP ────────────────────────────────────────
	// Kept here, not by the page: one closed and opened again finds what was asked.

	/** The machines asked for their logs, until the hub answered and the desktop's dialog closed. */
	const downloading = ref<ReadonlySet<string>>(new Set());
	/** Why a machine gave none, by its id, until its button is pressed again. */
	const downloadFailures = ref<Readonly<Record<string, { readonly message: string }>>>({});

	async function download(id: string): Promise<void> {
		if (downloading.value.has(id)) return;
		downloading.value = new Set([...downloading.value, id]);
		const { [id]: _, ...others } = downloadFailures.value;
		downloadFailures.value = others;
		const started = await downloadMachineLogs(id);
		downloading.value = new Set([...downloading.value].filter((other) => other !== id));
		if (started.kind === "failed") {
			downloadFailures.value = { ...downloadFailures.value, [id]: started };
		}
	}

	return {
		state,
		readError,
		switchErrors,
		downloading,
		downloadFailures,
		read,
		turn,
		show,
		hide,
		changed,
		download,
	};
});
