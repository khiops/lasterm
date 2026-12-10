import {
	type AppActionId,
	isPlainObject,
	type ShortcutSnapshot,
	validateShortcutOverrides,
} from "@lasterm/shared";
import { defineStore } from "pinia";
import { onScopeDispose, ref } from "vue";
import { hubFetch } from "../utils/hub-fetch.js";
import { hubBaseUrl } from "../utils/hub-url.js";
import { useAuthStore } from "./auth.js";
import { useConfigStore } from "./config.js";

type BindingStatus = "loading" | "ready" | "unavailable" | "unsupported";
export type BindingWrite =
	| { kind: "confirmed" }
	| { kind: "refused"; detail: string | null }
	| { kind: "unknown" };
type BindingOperation = BindingWrite | { kind: "pending" };

export const useKeybindingsStore = defineStore("keybindings", () => {
	const snapshot = ref<ShortcutSnapshot | null>(null);
	const status = ref<BindingStatus>("loading");
	const operations = ref<Partial<Record<AppActionId, BindingOperation>>>({});
	let connection = 0;
	let authenticated = false;
	let queued = false;
	let read: Promise<void> | null = null;
	let retry: ReturnType<typeof setTimeout> | undefined;
	let delay = 250;
	let sequence = 0;
	let minimumRead = 0;

	function disconnected(): void {
		connection++;
		authenticated = false;
		queued = false;
		minimumRead = 0;
		clearTimeout(retry);
		status.value = snapshot.value ? "unavailable" : "loading";
	}

	function connected(): void {
		disconnected();
		authenticated = true;
		delay = 250;
		void refresh();
	}

	async function readSnapshot(generation: number): Promise<void> {
		const currentRead = ++sequence;
		const token = useAuthStore().token;
		if (!token) return;
		const applyFiles = useConfigStore().beginShortcutFilesRead();
		try {
			const response = await hubFetch(`${hubBaseUrl()}/api/config/ui?keybindings=1`, {
				headers: { Authorization: `Bearer ${token}` },
				signal: AbortSignal.timeout(27_000),
			});
			if (!response.ok) throw new Error("Shortcut read was refused");
			const data: unknown = await response.json();
			if (generation !== connection || token !== useAuthStore().token || currentRead < minimumRead)
				return;
			if (
				!isPlainObject(data) ||
				(data.onChannelDead !== "readonly" && data.onChannelDead !== "close")
			) {
				throw new Error("Invalid UI configuration response");
			}
			const { keybindings: state, experimental } = data;
			applyFiles(isPlainObject(experimental) && experimental.fileTransfer === true);
			if (!Object.hasOwn(data, "keybindings")) {
				snapshot.value = { overrides: {}, diagnostic: null };
				status.value = "unsupported";
				return;
			}
			if (
				!isPlainObject(state) ||
				(state.diagnostic !== null && typeof state.diagnostic !== "string")
			) {
				throw new Error("Invalid shortcut snapshot");
			}
			const parsed = validateShortcutOverrides(state.overrides);
			if ("issue" in parsed) throw new Error("Invalid shortcut map");
			snapshot.value = { overrides: parsed.overrides, diagnostic: state.diagnostic };
			status.value = "ready";
			delay = 250;
		} catch {
			if (generation !== connection || token !== useAuthStore().token || currentRead < minimumRead)
				return;
			status.value = "unavailable";
			if (!queued) {
				retry = setTimeout(() => {
					void refresh();
				}, delay);
				delay = Math.min(delay * 2, 4_000);
			}
		}
	}

	function refresh(): Promise<void> {
		if (!authenticated || status.value === "unsupported") return Promise.resolve();
		clearTimeout(retry);
		queued = true;
		if (read) return read;
		read = (async () => {
			try {
				while (authenticated && queued && status.value !== "unsupported") {
					queued = false;
					await readSnapshot(connection);
				}
			} finally {
				read = null;
			}
		})();
		return read;
	}

	function reconcileUnknownSave(): void {
		if (status.value === "unsupported") return;
		minimumRead = sequence + 1;
		status.value = "unavailable";
		void refresh();
	}

	async function save(id: AppActionId, value: string | null): Promise<BindingWrite> {
		if (!authenticated || status.value !== "ready") return { kind: "refused", detail: null };
		operations.value[id] = { kind: "pending" };
		const hub = hubBaseUrl();
		const auth = useAuthStore();
		let result: BindingWrite;
		try {
			const response = await hubFetch(`${hub}/api/config/keybindings`, {
				method: "PUT",
				headers: { Authorization: `Bearer ${auth.token}`, "Content-Type": "application/json" },
				body: JSON.stringify({ id, value }),
				signal: AbortSignal.timeout(27_000),
			});
			const body: unknown = await response.json();
			if (response.ok && isPlainObject(body) && body.ok === true) result = { kind: "confirmed" };
			else if (
				!response.ok &&
				isPlainObject(body) &&
				isPlainObject(body.error) &&
				["KEYBINDING_REFUSED", "VALIDATION_ERROR"].includes(String(body.error.code))
			) {
				result = {
					kind: "refused",
					detail: typeof body.error.message === "string" ? body.error.message : null,
				};
			} else if (response.status === 401 || response.status === 403) {
				result = { kind: "refused", detail: null };
			} else result = { kind: "unknown" };
		} catch {
			result = { kind: "unknown" };
		}
		operations.value[id] = result;
		if (hub !== hubBaseUrl()) return result;
		if (result.kind === "unknown") reconcileUnknownSave();
		else if (result.kind === "confirmed") void refresh();
		return result;
	}

	onScopeDispose(disconnected);
	return { snapshot, status, operations, connected, disconnected, refresh, save };
});
