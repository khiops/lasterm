import { randomBytes } from "node:crypto";
import { tokensEqual } from "../auth.js";

/**
 * Download tickets (#840): what lets a browser's ordinary download, an `<a>`
 * that carries no header, reach a download route. A ticket is made for one
 * token's request through the bearer, for one host and one normalised path (or
 * the plan of one archive, or one machine's logs), used once, within
 * `TICKET_TTL_MS`, and only on the route of its kind. Kept in memory: a restart
 * forgets them.
 *
 * An archive's ticket also holds one of its token's few places, from the moment
 * it is given until it expires unused or the request that used it is over.
 */

/** How long a ticket stays usable. */
export const TICKET_TTL_MS = 60_000;

/** How many tickets of one kind a token may hold, archives aside; a new one drops the oldest. */
export const TICKETS_PER_TOKEN = 32;

/** How many archives one token may have, waiting for their request, opening or being sent. */
export const ARCHIVES_PER_TOKEN = 4;

export type TicketKind = "file" | "archive" | "logs";

/** What a ticket opens. */
export interface TicketGrant<T = unknown> {
	readonly kind: TicketKind;
	/** The host, or for `logs` the machine: `local`, or a remote host's id. */
	readonly hostId: string;
	/** The normalised path of a file ticket, or an archive ticket's plan; null for logs. */
	readonly payload: T;
	/**
	 * The hash of the token that asked, which is judged again when the ticket is
	 * used; null where the hub checks none.
	 */
	readonly tokenHash: string | null;
}

/** A ticket's grant once used, with the token that asked for it. */
export interface UsedTicket extends TicketGrant {
	readonly tokenId: string;
	/** Give an archive's place back: once its request is refused, or its answer is over. */
	release(): void;
}

interface Held extends TicketGrant {
	readonly ticket: string;
	readonly tokenId: string;
	readonly expires: number;
}

export class DownloadTickets {
	private readonly held: Held[] = [];
	/** How many archives of each token are opening or being sent. */
	private readonly archives = new Map<string, number>();

	constructor(private readonly now: () => number = () => Date.now()) {}

	issue(
		tokenId: string,
		grant: TicketGrant & { readonly kind: Exclude<TicketKind, "archive"> },
	): { ticket: string; expiresIn: number } {
		this.sweep();
		const mine = this.of(tokenId, grant.kind);
		if (mine.length >= TICKETS_PER_TOKEN) {
			const oldest = mine[0];
			if (oldest !== undefined) this.held.splice(this.held.indexOf(oldest), 1);
		}
		return this.give(tokenId, grant);
	}

	/** A ticket for an archive, or null when its token has no place left: none is taken from another. */
	issueArchive(
		tokenId: string,
		grant: Omit<TicketGrant, "kind">,
	): { ticket: string; expiresIn: number } | null {
		this.sweep();
		const taken = this.of(tokenId, "archive").length + (this.archives.get(tokenId) ?? 0);
		if (taken >= ARCHIVES_PER_TOKEN) return null;
		// A plan may be large: it goes once its ticket is worth nothing, asked for or not.
		setTimeout(() => this.sweep(), TICKET_TTL_MS + 1_000).unref();
		return this.give(tokenId, { ...grant, kind: "archive" });
	}

	/**
	 * Use `ticket` for a request of `kind` on `hostId`: its grant, once, or null
	 * when it is unknown, expired, used, of another kind or for another host.
	 */
	take(ticket: string, kind: TicketKind, hostId: string): UsedTicket | null {
		this.sweep();
		const index = this.held.findIndex((held) => tokensEqual(held.ticket, ticket));
		if (index === -1) return null;
		const held = this.held[index] as Held;
		if (held.kind !== kind || held.hostId !== hostId) return null;
		this.held.splice(index, 1);
		const { kind: ofKind, payload, tokenHash, tokenId } = held;
		return {
			kind: ofKind,
			hostId,
			payload,
			tokenId,
			tokenHash,
			release: ofKind === "archive" ? this.archiveOpen(tokenId) : () => {},
		};
	}

	private give(tokenId: string, grant: TicketGrant): { ticket: string; expiresIn: number } {
		const ticket = randomBytes(32).toString("base64url");
		this.held.push({ ...grant, ticket, tokenId, expires: this.now() + TICKET_TTL_MS });
		return { ticket, expiresIn: TICKET_TTL_MS / 1000 };
	}

	private of(tokenId: string, kind: TicketKind): Held[] {
		return this.held.filter((held) => held.tokenId === tokenId && held.kind === kind);
	}

	/** Count an archive of `tokenId` until the returned function is called. */
	private archiveOpen(tokenId: string): () => void {
		this.archives.set(tokenId, (this.archives.get(tokenId) ?? 0) + 1);
		let over = false;
		return () => {
			if (over) return;
			over = true;
			const left = (this.archives.get(tokenId) ?? 1) - 1;
			if (left > 0) this.archives.set(tokenId, left);
			else this.archives.delete(tokenId);
		};
	}

	private sweep(): void {
		const now = this.now();
		for (let i = this.held.length - 1; i >= 0; i--) {
			if ((this.held[i] as Held).expires <= now) this.held.splice(i, 1);
		}
	}
}

declare module "fastify" {
	interface FastifyRequest {
		/** The grant of the download ticket the auth hook took for this request (#840), or null. */
		downloadGrant: UsedTicket | null;
	}
}
