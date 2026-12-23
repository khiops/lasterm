import type { Database } from "./sqlite.js";

/** What is kept of one machine's detailed logging (#1339); times in ms since 1970. */
export interface LogDetailRow {
	/** `local` for the hub's own computer, or a remote host's id. */
	readonly machineId: string;
	/** When its detail ends; null while it is off, or on by hand alone. */
	readonly endsAt: number | null;
	/** When it last ended by itself; null once it is switched again. */
	readonly endedAt: number | null;
	/** Off although config.toml asks every machine for detail. */
	readonly excepted: boolean;
}

interface StoredRow {
	machine_id: string;
	ends_at: number | null;
	ended_at: number | null;
	excepted: number;
}

export class LogDetailDAL {
	constructor(private readonly db: Database) {}

	list(): LogDetailRow[] {
		return (this.db.prepare("SELECT * FROM log_detail_machines").all() as StoredRow[]).map(
			(row) => ({
				machineId: row.machine_id,
				endsAt: row.ends_at,
				endedAt: row.ended_at,
				excepted: row.excepted === 1,
			}),
		);
	}

	/** Every remote host's id. */
	remoteHosts(): string[] {
		return (
			this.db.prepare("SELECT id FROM hosts WHERE type = 'ssh' ORDER BY id").all() as {
				id: string;
			}[]
		).map((row) => row.id);
	}

	/** All of them or none. */
	save(rows: readonly LogDetailRow[]): void {
		this.db.transaction(() => {
			for (const row of rows) {
				this.db
					.prepare(
						`INSERT INTO log_detail_machines (machine_id, ends_at, ended_at, excepted)
						 VALUES (?, ?, ?, ?)
						 ON CONFLICT(machine_id) DO UPDATE SET
						   ends_at = excluded.ends_at,
						   ended_at = excluded.ended_at,
						   excepted = excluded.excepted`,
					)
					.run(row.machineId, row.endsAt, row.endedAt, row.excepted ? 1 : 0);
			}
		})();
	}

	/** Every machine off, with no date and no exception left. */
	clear(): void {
		this.db.prepare("DELETE FROM log_detail_machines").run();
	}
}
