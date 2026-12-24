/**
 * The desktop shell's downloads as the page asks them (#840): the shell writes the files, holds
 * the state and every local path; the page names a destination by the id the shell gave it.
 */
import type { ExistingAnswer, PlanItem, TakenName } from "./download-plan.js";

/** A folder of this computer the shell offers or the person chose. */
export interface DownloadFolder {
	readonly id: string;
	/** Its full path, to show. */
	readonly path: string;
}

export interface DownloadStartRequest {
	readonly folderId: string;
	/** The count the answer was given on: Replace covers the files it found, and no other. */
	readonly countId: string;
	readonly hostId: string;
	readonly hostLabel: string;
	readonly channelId: string;
	readonly label: string;
	readonly items: readonly PlanItem[];
	/** Null when nothing was there: a name taken since is asked about. */
	readonly existing: ExistingAnswer | null;
}

export interface DownloadsEngine {
	/** The last folder used, or the system's Downloads. */
	offerFolder(): Promise<DownloadFolder>;
	/** The system's dialog; null when it was left. */
	chooseFolder(): Promise<DownloadFolder | null>;
	/** Which of the items have their name taken in the folder. */
	count(
		folderId: string,
		items: readonly PlanItem[],
	): Promise<{ readonly id: string; readonly taken: readonly TakenName[] }>;
	start(request: DownloadStartRequest): Promise<void>;
}

/** Filled in with the shell's commands. */
export function downloadsEngine(): DownloadsEngine {
	throw new Error("The desktop downloads are not connected yet");
}
