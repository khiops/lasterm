import { hubFetch } from "./hub-fetch.js";
import { hubBaseUrl } from "./hub-url.js";
import { isWindowsDesktop } from "./tauri-runtime.js";

export async function readExplorerMenuVisible(): Promise<boolean | null> {
	if (!isWindowsDesktop()) return null;
	const { invoke } = await import("@tauri-apps/api/core");
	return invoke<boolean | null>("get_explorer_menu_visible");
}

export async function saveExplorerMenuVisible(visible: boolean): Promise<void> {
	const { invoke } = await import("@tauri-apps/api/core");
	await invoke("set_explorer_menu_visible", { visible });
}

/** Once invalidated, an old read cannot publish, even if the new read fails. */
export function createExplorerProfilePublisher() {
	let latest = 0;
	let publisher: Promise<number | null> | undefined;

	return async (hostId: string | undefined, token: string | null): Promise<void> => {
		const generation = ++latest;
		try {
			const { invoke } = await import("@tauri-apps/api/core");
			publisher ??= invoke<number | null>("get_explorer_profile_publisher").catch((error) => {
				publisher = undefined;
				throw error;
			});
			const document = await publisher;
			if (document === null || generation !== latest) return;
			const revision = { document, generation };
			// Invalidate outstanding native publications even when a read cannot start.
			const current = await invoke<boolean>("begin_explorer_profile_refresh", revision);
			if (!current || generation !== latest || hostId === undefined || token === null) return;
			const response = await hubFetch(
				`${hubBaseUrl()}/api/hosts/${encodeURIComponent(hostId)}/explorer-profiles`,
				{ headers: { Authorization: `Bearer ${token}` } },
			);
			if (response.status !== 200) return;
			const profiles: unknown = await response.json();
			if (generation === latest)
				await invoke("publish_explorer_profiles", { ...revision, profiles });
		} catch (error) {
			console.warn("[desktop] could not refresh File Explorer profiles:", error);
		}
	};
}
