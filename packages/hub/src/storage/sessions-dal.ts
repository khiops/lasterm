import type { BuildChannel, Session, SessionStatus } from "@lasterm/shared";
import type { CreateSessionInput } from "./meta-types.js";
import type { Database } from "./sqlite.js";

export interface SshDaemonEndpoint {
	sessionId: string;
	route: string;
	username: string;
	fingerprint: string;
	channel: BuildChannel;
	dir: string;
	/** 0: default endpoint, 1: recovery pending its first inventory, 2: recovered. */
	recovering: 0 | 1 | 2;
	launchDeadline?: number | null;
	binarySha256?: string | null;
	/** Legacy migration reserves the socket before dispatch and keeps it private after adoption. */
	migrationState?: "pending" | "completed" | null;
}

// ─── Row types ───────────────────────────────────────────────────────────────

interface SessionRow {
	id: string;
	host_id: string;
	status: string;
	created_at: string;
	updated_at: string;
}

// ─── Row mapper ──────────────────────────────────────────────────────────────

function rowToSession(row: SessionRow): Session {
	return {
		id: row.id,
		hostId: row.host_id,
		status: row.status as SessionStatus,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
}

// ─── SessionsDAL ─────────────────────────────────────────────────────────────

export class SessionsDAL {
	constructor(private db: Database) {}

	sshDaemonEndpoint(hostId: string): SshDaemonEndpoint | undefined {
		return this.db
			.prepare(
				`SELECT session_id AS sessionId, route, username, fingerprint, channel, state_dir AS dir, recovering,
		 launch_deadline AS launchDeadline, binary_sha256 AS binarySha256,
		 migration_state AS migrationState
			 FROM ssh_daemon_endpoints WHERE host_id = ?`,
			)
			.get(hostId) as SshDaemonEndpoint | undefined;
	}

	saveSshDaemonEndpoint(hostId: string, endpoint: SshDaemonEndpoint): void {
		this.db
			.prepare(
				`INSERT INTO ssh_daemon_endpoints
		 (host_id, session_id, route, username, fingerprint, channel, state_dir, recovering, launch_deadline, binary_sha256, migration_state)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(host_id) DO UPDATE SET
			 session_id = excluded.session_id,
			 route = excluded.route, username = excluded.username, fingerprint = excluded.fingerprint,
			 channel = excluded.channel, state_dir = excluded.state_dir,
			 recovering = excluded.recovering, launch_deadline = excluded.launch_deadline,
		 binary_sha256 = excluded.binary_sha256, migration_state = excluded.migration_state`,
			)
			.run(
				hostId,
				endpoint.sessionId,
				endpoint.route,
				endpoint.username,
				endpoint.fingerprint,
				endpoint.channel,
				endpoint.dir,
				endpoint.recovering,
				endpoint.launchDeadline ?? null,
				endpoint.binarySha256 ?? null,
				endpoint.migrationState ?? null,
			);
	}

	forgetSshDaemonEndpoint(hostId: string): void {
		this.db
			.prepare("DELETE FROM ssh_daemon_endpoints WHERE host_id = ? AND migration_state IS NULL")
			.run(hostId);
	}

	forgetSshDaemonSession(hostId: string, sessionId: string): void {
		this.db
			.prepare(
				"DELETE FROM ssh_daemon_endpoints WHERE host_id = ? AND session_id = ? AND migration_state IS NULL",
			)
			.run(hostId, sessionId);
	}

	// ─── Sessions ───────────────────────────────────────────────────────────

	createSession(input: CreateSessionInput): void {
		const now = new Date().toISOString();
		this.db
			.prepare(
				`INSERT INTO sessions (id, host_id, status, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?)`,
			)
			.run(input.id, input.hostId, input.status, now, now);
	}

	getSession(id: string): Session | undefined {
		const row = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as
			| SessionRow
			| undefined;
		return row ? rowToSession(row) : undefined;
	}

	listSessions(hostId?: string): Session[] {
		const rows = (
			hostId
				? this.db
						.prepare("SELECT * FROM sessions WHERE host_id = ? ORDER BY created_at ASC")
						.all(hostId)
				: this.db.prepare("SELECT * FROM sessions ORDER BY created_at ASC").all()
		) as SessionRow[];
		return rows.map(rowToSession);
	}

	/** The sessions that are not closed, oldest first: what `GET /api/sessions` lists by default. */
	listOpenSessions(hostId?: string): Session[] {
		const rows = (
			hostId
				? this.db
						.prepare(
							"SELECT * FROM sessions WHERE host_id = ? AND status != 'closed' ORDER BY created_at ASC",
						)
						.all(hostId)
				: this.db
						.prepare("SELECT * FROM sessions WHERE status != 'closed' ORDER BY created_at ASC")
						.all()
		) as SessionRow[];
		return rows.map(rowToSession);
	}

	/**
	 * What a hub start leaves of the sessions (#911): every session it does not
	 * hold is closed, and every closed session no terminal belongs to goes. A
	 * closed session a terminal still names stays, for that terminal's host is
	 * found through it. Says how many it closed and deleted.
	 */
	sweepSessions(heldIds: readonly string[]): { closed: number; deleted: number } {
		const now = new Date().toISOString();
		const closed = this.db
			.prepare(
				`UPDATE sessions SET status = 'closed', updated_at = ?
				 WHERE status != 'closed' AND id NOT IN (SELECT value FROM json_each(?))`,
			)
			.run(now, JSON.stringify(heldIds)).changes;
		const deleted = this.db
			.prepare(
				`DELETE FROM sessions WHERE status = 'closed'
				 AND NOT EXISTS (SELECT 1 FROM channels c WHERE c.session_id = sessions.id)`,
			)
			.run().changes;
		return { closed, deleted };
	}

	updateSessionStatus(id: string, status: SessionStatus): void {
		const now = new Date().toISOString();
		this.db
			.prepare("UPDATE sessions SET status = ?, updated_at = ? WHERE id = ?")
			.run(status, now, id);
	}

	deleteSession(id: string): void {
		this.db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
	}

	markAllSessionsClosed(): number {
		const now = new Date().toISOString();
		const result = this.db
			.prepare("UPDATE sessions SET status = 'closed', updated_at = ? WHERE status != 'closed'")
			.run(now);
		return result.changes;
	}

	/** Mark non-closed sessions for a host as disconnected. */
	markHostSessionDisconnected(hostId: string): number {
		const now = new Date().toISOString();
		const result = this.db
			.prepare(
				`UPDATE sessions SET status = 'disconnected', updated_at = ?
				 WHERE host_id = ? AND status != 'closed'`,
			)
			.run(now, hostId);
		return result.changes;
	}
}
