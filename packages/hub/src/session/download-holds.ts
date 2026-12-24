/** How long after its last download response a host is still not let go of by the hub itself. */
export const DOWNLOAD_HOLD_MS = 20_000;

interface HostDownloads {
	/** Each download with a response open, and how many of its responses are. */
	readonly open: Map<string | symbol, number>;
	/** Responses asked for whose file is still being opened. */
	opening: number;
	/** Running from the end of the last response open. */
	afterLast: ReturnType<typeof setTimeout> | null;
}

/**
 * The downloads that read from each host (#840). Two things are asked of them,
 * apart: how many there are now, which the questions about a host's connection
 * name, and whether the hub may let go of the host by itself. The second also
 * waits for a response being opened, and for `DOWNLOAD_HOLD_MS` after the last
 * one: a folder's download asks for its files one after another, and must find
 * its host still there between two of them.
 */
export class DownloadHolds {
	private readonly hosts = new Map<string, HostDownloads>();

	/** `onFree` is told a host that `holds` no longer says is held. */
	constructor(private readonly onFree: (hostId: string) => void) {}

	/** How many downloads have a response open on the host. */
	count(hostId: string): number {
		return this.hosts.get(hostId)?.open.size ?? 0;
	}

	/** Whether the hub is to keep the host for a download, one between two responses included. */
	holds(hostId: string): boolean {
		return this.hosts.has(hostId);
	}

	/**
	 * Count a response from the host until the returned function is called.
	 * Those of the same `download` count once; one without counts for itself.
	 */
	opened(hostId: string, download?: string): () => void {
		const host = this.host(hostId);
		const key = download ?? Symbol("download");
		host.open.set(key, (host.open.get(key) ?? 0) + 1);
		if (host.afterLast !== null) clearTimeout(host.afterLast);
		host.afterLast = null;
		return once(() => {
			const left = (host.open.get(key) ?? 1) - 1;
			if (left > 0) {
				host.open.set(key, left);
				return;
			}
			host.open.delete(key);
			if (host.open.size > 0) return;
			host.afterLast = setTimeout(() => {
				host.afterLast = null;
				this.freeIfDone(hostId, host);
			}, DOWNLOAD_HOLD_MS);
			host.afterLast.unref();
		});
	}

	/** Hold the host, without counting, while a response is being opened. */
	opening(hostId: string): () => void {
		const host = this.host(hostId);
		host.opening++;
		return once(() => {
			host.opening--;
			this.freeIfDone(hostId, host);
		});
	}

	/** Forget every host, and tell nobody. */
	shutdown(): void {
		for (const { afterLast } of this.hosts.values()) {
			if (afterLast !== null) clearTimeout(afterLast);
		}
		this.hosts.clear();
	}

	private host(hostId: string): HostDownloads {
		let host = this.hosts.get(hostId);
		if (host === undefined) {
			host = { open: new Map(), opening: 0, afterLast: null };
			this.hosts.set(hostId, host);
		}
		return host;
	}

	private freeIfDone(hostId: string, host: HostDownloads): void {
		if (host.open.size > 0 || host.opening > 0 || host.afterLast !== null) return;
		if (this.hosts.get(hostId) !== host) return;
		this.hosts.delete(hostId);
		this.onFree(hostId);
	}
}

function once(action: () => void): () => void {
	let done = false;
	return () => {
		if (done) return;
		done = true;
		action();
	};
}
