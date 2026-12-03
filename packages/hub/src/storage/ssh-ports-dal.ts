import { generateId, type SshPortInput } from "@lasterm/shared";
import type { Database } from "./sqlite.js";

export interface SshPortRule extends SshPortInput {
	id: string;
	host_id: string;
	revision: number;
}

type RuleRow = Omit<SshPortRule, "enabled"> & { enabled: number };

function rule(row: RuleRow): SshPortRule {
	return { ...row, enabled: row.enabled === 1 };
}

export class SshPortClaimed extends Error {
	constructor() {
		super("Another enabled SSH port rule already uses this local port.");
	}
}

export class SshPortsDAL {
	constructor(private readonly db: Database) {}

	list(hostId: string): SshPortRule[] {
		return (
			this.db
				.prepare("SELECT * FROM ssh_port_rules WHERE host_id = ? ORDER BY local_port, id")
				.all(hostId) as RuleRow[]
		).map(rule);
	}

	get(hostId: string, id: string): SshPortRule | undefined {
		const row = this.db
			.prepare("SELECT * FROM ssh_port_rules WHERE id = ? AND host_id = ?")
			.get(id, hostId) as RuleRow | undefined;
		return row && rule(row);
	}

	authority(hostId: string): string | undefined {
		const row = this.db
			.prepare("SELECT route FROM ssh_port_authority WHERE host_id = ?")
			.get(hostId) as { route: string } | undefined;
		return row?.route;
	}

	/** The first saved rule establishes authority. Only an explicit accepted dial can advance it. */
	authorizeExisting(hostId: string, route: string): void {
		this.db
			.prepare("UPDATE ssh_port_authority SET route = ? WHERE host_id = ? AND route <> ?")
			.run(route, hostId, route);
	}

	create(hostId: string, input: SshPortInput, route: string | null): SshPortRule {
		const id = generateId();
		return this.db.transaction(() => {
			this.checkClaim(id, input);
			this.db
				.prepare("INSERT INTO ssh_port_authority VALUES (?, ?) ON CONFLICT(host_id) DO NOTHING")
				.run(hostId, route ?? "");
			this.db
				.prepare(
					"INSERT INTO ssh_port_rules (id, host_id, local_port, remote_host, remote_port, enabled) VALUES (?, ?, ?, ?, ?, ?)",
				)
				.run(
					id,
					hostId,
					input.local_port,
					input.remote_host,
					input.remote_port,
					Number(input.enabled),
				);
			return { id, host_id: hostId, revision: 0, ...input };
		})();
	}

	update(hostId: string, id: string, input: Partial<SshPortInput>): SshPortRule | undefined {
		return this.db.transaction(() => {
			const before = this.get(hostId, id);
			if (!before) return undefined;
			const after = { ...before, ...input };
			this.checkClaim(id, after);
			if (
				after.local_port !== before.local_port ||
				after.remote_host !== before.remote_host ||
				after.remote_port !== before.remote_port
			) {
				after.revision += 1;
			}
			this.db
				.prepare(
					"UPDATE ssh_port_rules SET local_port = ?, remote_host = ?, remote_port = ?, enabled = ?, revision = ? WHERE id = ? AND host_id = ?",
				)
				.run(
					after.local_port,
					after.remote_host,
					after.remote_port,
					Number(after.enabled),
					after.revision,
					id,
					hostId,
				);
			return after;
		})();
	}

	remove(hostId: string, id: string): boolean {
		return (
			this.db.prepare("DELETE FROM ssh_port_rules WHERE id = ? AND host_id = ?").run(id, hostId)
				.changes > 0
		);
	}

	private checkClaim(id: string, input: SshPortInput): void {
		if (!input.enabled) return;
		const claimed = this.db
			.prepare("SELECT id FROM ssh_port_rules WHERE local_port = ? AND enabled = 1 AND id <> ?")
			.get(input.local_port, id);
		if (claimed) throw new SshPortClaimed();
	}
}
