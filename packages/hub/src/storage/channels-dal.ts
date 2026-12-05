import {
	type Channel,
	type ChannelEndReason,
	type ChannelStatus,
	generateId,
} from "@lasterm/shared";
import type { CreateChannelInput } from "./meta-types.js";
import type { Database } from "./sqlite.js";

// ─── Row types ───────────────────────────────────────────────────────────────

interface ChannelRow {
	id: string;
	session_id: string;
	group_id: string | null;
	title: string | null;
	shell: string;
	args: string;
	cwd: string | null;
	env_json: string | null;
	cols: number;
	rows: number;
	status: string;
	exit_code: number | null;
	profile_json: string | null;
	is_welcome: number;
	icon: string | null;
	direct_process: number;
	dynamic_title: string | null;
	process_title: string | null;
	launch_profile_id: string | null;
	elevated: number;
	elevation_method: string | null;
	end_reason: string | null;
	end_id: string | null;
	created_at: string;
	updated_at: string;
}

/**
 * What the `shell` column holds for a terminal with no shell of its own (#583).
 *
 * The column is NOT NULL, so none is the empty string, as `args` holds `[]`
 * for no arguments. It used to be "/bin/sh", made up here and sent to the host
 * on every restart: a shell nobody chose, and none at all on Windows. Read
 * back, it is no shell, and the SPAWN names none, as for a new terminal.
 */
const NO_SHELL = "";

// ─── Row mapper ──────────────────────────────────────────────────────────────

function rowToChannel(row: ChannelRow): Channel {
	const ch: Channel = {
		id: row.id,
		sessionId: row.session_id,
		cols: row.cols,
		rows: row.rows,
		status: row.status as ChannelStatus,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
	if (row.shell !== NO_SHELL) ch.shell = row.shell;
	if (row.group_id != null) ch.groupId = row.group_id;
	if (row.title != null) ch.title = row.title;
	if (row.cwd != null) ch.cwd = row.cwd;
	if (row.env_json != null) ch.envJson = row.env_json;
	if (row.exit_code != null) ch.exitCode = row.exit_code;
	if (row.profile_json != null) ch.profileJson = row.profile_json;
	if (row.is_welcome === 1) ch.isWelcome = true;
	if (row.icon != null) ch.icon = row.icon;
	if (row.direct_process === 1) ch.directProcess = true;
	if (row.dynamic_title != null) ch.dynamicTitle = row.dynamic_title;
	if (row.process_title != null) ch.processTitle = row.process_title;
	if (row.launch_profile_id != null) ch.launchProfileId = row.launch_profile_id;
	if (row.elevated === 1) ch.elevated = true;
	if (row.elevation_method != null) ch.elevationMethod = row.elevation_method;
	// Only a reason this hub knows: anything else says nothing it can act on.
	if (
		row.end_reason === "killed" ||
		row.end_reason === "stopped" ||
		row.end_reason === "ssh_daemon_lost" ||
		row.end_reason === "ssh_daemon_detached"
	) {
		ch.endReason = row.end_reason;
	}
	if (row.end_id != null) ch.endId = row.end_id;
	if (row.args && row.args !== "[]") {
		try {
			const parsed = JSON.parse(row.args) as string[];
			if (parsed.length > 0) ch.args = parsed;
		} catch {
			// Ignore malformed JSON — treat as no args
		}
	}
	return ch;
}

// ─── ChannelsDAL ─────────────────────────────────────────────────────────────

export class ChannelsDAL {
	constructor(private db: Database) {}

	// ─── Channels ───────────────────────────────────────────────────────────

	createChannel(input: CreateChannelInput): void {
		const now = new Date().toISOString();
		this.db
			.prepare(
				`INSERT INTO channels (
				id, session_id, shell, args, cwd, title, status, cols, rows,
				icon, direct_process, launch_profile_id, elevated, elevation_method,
				created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				input.id,
				input.sessionId,
				input.shell ?? NO_SHELL,
				input.args ? JSON.stringify(input.args) : "[]",
				input.cwd ?? null,
				input.title ?? null,
				input.status,
				input.cols ?? 80,
				input.rows ?? 24,
				input.icon ?? null,
				input.directProcess ? 1 : 0,
				input.launchProfileId ?? null,
				input.elevated ? 1 : 0,
				input.elevationMethod ?? null,
				now,
				now,
			);
	}

	getChannel(id: string): Channel | undefined {
		const row = this.db.prepare("SELECT * FROM channels WHERE id = ?").get(id) as
			| ChannelRow
			| undefined;
		return row ? rowToChannel(row) : undefined;
	}

	/** Whether meta.db has a row for this channel: one primary-key lookup. */
	hasChannel(id: string): boolean {
		return this.db.prepare("SELECT 1 FROM channels WHERE id = ?").get(id) !== undefined;
	}

	/** Look up a channel along with its host info (needed for respawn). */
	getChannelWithHost(
		channelId: string,
	): { channel: Channel; hostId: string; hostType: string } | null {
		const row = this.db
			.prepare(
				`SELECT c.*, s.host_id, h.type AS host_type
				 FROM channels c
				 JOIN sessions s ON c.session_id = s.id
				 JOIN hosts h ON s.host_id = h.id
				 WHERE c.id = ?`,
			)
			.get(channelId) as (ChannelRow & { host_id: string; host_type: string }) | undefined;
		if (!row) return null;
		return {
			channel: rowToChannel(row),
			hostId: row.host_id,
			hostType: row.host_type,
		};
	}

	/**
	 * Which host every channel belongs to, by channel id.
	 *
	 * A channel row names its session, not its host, so a client holding a
	 * channel id and nothing else cannot say where that terminal lives. That is
	 * exactly the client's position for a tab left over from a previous run: it
	 * knows the channel, and until it knows the host it can neither name the tab
	 * nor mark it.
	 */
	listChannelHosts(): Map<string, string> {
		const rows = this.db
			.prepare(
				`SELECT c.id, s.host_id
				 FROM channels c
				 JOIN sessions s ON c.session_id = s.id`,
			)
			.all() as Array<{ id: string; host_id: string }>;
		return new Map(rows.map((row) => [row.id, row.host_id]));
	}

	listChannels(sessionId?: string): Channel[] {
		const rows = (
			sessionId
				? this.db
						.prepare("SELECT * FROM channels WHERE session_id = ? ORDER BY created_at ASC")
						.all(sessionId)
				: this.db.prepare("SELECT * FROM channels ORDER BY created_at ASC").all()
		) as ChannelRow[];
		return rows.map(rowToChannel);
	}

	/**
	 * Every channel of a host, whichever of its sessions holds it, in one
	 * statement (#911): by session, oldest first, then by channel, oldest first.
	 */
	listChannelsOnHost(hostId: string): Channel[] {
		const rows = this.db
			.prepare(
				`SELECT c.* FROM channels c
				 JOIN sessions s ON c.session_id = s.id
				 WHERE s.host_id = ?
				 ORDER BY s.created_at ASC, c.created_at ASC`,
			)
			.all(hostId) as ChannelRow[];
		return rows.map(rowToChannel);
	}

	/**
	 * The ids of the dead channels, of one host or of all, and nothing else
	 * of them: what a purge deletes. The status index picks them, however many
	 * other rows are stored (#1119).
	 */
	listDeadChannelIds(hostId?: string): string[] {
		const rows = (
			hostId !== undefined
				? this.db
						.prepare(
							`SELECT c.id FROM channels c
							 JOIN sessions s ON c.session_id = s.id
							 WHERE c.status = 'dead' AND s.host_id = ?`,
						)
						.all(hostId)
				: this.db.prepare("SELECT id FROM channels WHERE status = 'dead'").all()
		) as Array<{ id: string }>;
		return rows.map((r) => r.id);
	}

	/**
	 * Record a channel's status, and why it ended when the hub ended it
	 * itself: `killed` or `stopped` (#592).
	 *
	 * `endReason` goes with `dead` only. A terminal that runs again has no end
	 * to explain, so any other status clears it. One already dead keeps what
	 * its end said when told again without a reason: a repeat of an end is not
	 * a new one. A reason given replaces the one there.
	 *
	 * The exit code and the end id go the same way: any other status clears
	 * them. `dead` over a row that was not dead gives the end a new id; told
	 * again, the end keeps the id it has (#932).
	 */
	updateChannelStatus(
		id: string,
		status: ChannelStatus,
		exitCode?: number,
		endReason?: ChannelEndReason,
	): void {
		const now = new Date().toISOString();
		// On the right of SET, `status` and `end_reason` are the row's values before this update.
		const endReasonSql = `end_reason = CASE
				WHEN @status <> 'dead' THEN NULL
				WHEN @endReason IS NOT NULL THEN @endReason
				WHEN status = 'dead' THEN end_reason
				ELSE NULL
			END`;
		// An end gets an id of its own, kept while it is told again and gone
		// once the terminal runs again (#932).
		const endIdSql = `end_id = CASE
				WHEN @status <> 'dead' THEN NULL
				WHEN status = 'dead' THEN end_id
				ELSE @endId
			END`;
		// An exit code is an end's: a terminal running again has none, whether
		// it was brought back by a revive or a restart that writes `live` (#932).
		const exitCodeSql =
			exitCode !== undefined
				? "exit_code = CASE WHEN @status <> 'dead' THEN NULL ELSE @exitCode END"
				: "exit_code = CASE WHEN @status <> 'dead' THEN NULL ELSE exit_code END";
		const params = {
			id,
			status,
			endReason: endReason ?? null,
			endId: generateId(),
			updatedAt: now,
			...(exitCode !== undefined && { exitCode }),
		};
		this.db
			.prepare(
				`UPDATE channels SET status = @status, ${exitCodeSql}, ${endReasonSql}, ${endIdSql},
				 updated_at = @updatedAt WHERE id = @id`,
			)
			.run(params);
	}

	/**
	 * Ends that a client needs to recognize when it missed their live report
	 * (#592, #1285).
	 */
	listEndedChannelsForSync(): Array<{
		id: string;
		sessionId: string;
		exitCode: number | null;
		endReason: "killed" | "ssh_daemon_detached";
	}> {
		const rows = this.db
			.prepare(
				`SELECT id, session_id, exit_code, end_reason FROM channels
				 WHERE status = 'dead' AND end_reason IN ('killed', 'ssh_daemon_detached')
				 ORDER BY created_at ASC`,
			)
			.all() as Array<{
			id: string;
			session_id: string;
			exit_code: number | null;
			end_reason: "killed" | "ssh_daemon_detached";
		}>;
		return rows.map((r) => ({
			id: r.id,
			sessionId: r.session_id,
			exitCode: r.exit_code,
			endReason: r.end_reason,
		}));
	}

	/**
	 * Put a dead channel back on a live session, for the shell that replaces it.
	 *
	 * Restarting a terminal keeps the terminal: the same id, the same tab, the
	 * same scrollback. What changes is the session it belongs to, which is a
	 * new one whenever the hub has been restarted since — and a row left on a
	 * closed session would be a channel nothing can reach. Its end is over:
	 * neither its exit code nor why it ended stays with it (#592).
	 */
	reviveChannel(id: string, sessionId: string, cols: number, rows: number): boolean {
		const now = new Date().toISOString();
		const result = this.db
			.prepare(
				`UPDATE channels
				 SET session_id = @sessionId, status = 'born', exit_code = NULL, end_reason = NULL, end_id = NULL,
				     cols = @cols, rows = @rows, updated_at = @updatedAt
				 WHERE id = @id`,
			)
			.run({ id, sessionId, cols, rows, updatedAt: now });
		return result.changes > 0;
	}

	updateChannelDimensions(id: string, cols: number, rows: number): boolean {
		const now = new Date().toISOString();
		const result = this.db
			.prepare("UPDATE channels SET cols = ?, rows = ?, updated_at = ? WHERE id = ?")
			.run(cols, rows, now, id);
		return result.changes > 0;
	}

	updateChannelTitle(id: string, title: string | null): boolean {
		const now = new Date().toISOString();
		const result = this.db
			.prepare("UPDATE channels SET title = ?, updated_at = ? WHERE id = ?")
			.run(title, now, id);
		return result.changes > 0;
	}

	updateDynamicTitle(channelId: string, title: string): void {
		const now = new Date().toISOString();
		this.db
			.prepare("UPDATE channels SET dynamic_title = ?, updated_at = ? WHERE id = ?")
			.run(title, now, channelId);
	}

	updateProcessTitle(channelId: string, title: string): void {
		const now = new Date().toISOString();
		this.db
			.prepare("UPDATE channels SET process_title = ?, updated_at = ? WHERE id = ?")
			.run(title, now, channelId);
	}

	/** A new run has set no title yet: the replaced run's are forgotten (#1171). */
	clearRunTitles(channelId: string): void {
		this.db
			.prepare("UPDATE channels SET dynamic_title = NULL, process_title = NULL WHERE id = ?")
			.run(channelId);
	}

	updateChannelConfig(
		channelId: string,
		config: {
			icon?: string | null;
			shell?: string | null;
			args?: string[];
			cwd?: string | null;
			directProcess?: boolean;
			/** Elevated with this method, or null for not elevated. */
			elevationMethod?: string | null;
			launchProfileId?: string | null;
		},
	): boolean {
		const sets: string[] = [];
		const params: Record<string, unknown> = { id: channelId };

		if (config.icon !== undefined) {
			sets.push("icon = @icon");
			params.icon = config.icon;
		}
		if (config.shell !== undefined) {
			sets.push("shell = @shell");
			// null takes the terminal's own shell away: it starts its agent's default.
			params.shell = config.shell ?? NO_SHELL;
		}
		if (config.args !== undefined) {
			sets.push("args = @args");
			params.args = JSON.stringify(config.args);
		}
		if (config.cwd !== undefined) {
			sets.push("cwd = @cwd");
			params.cwd = config.cwd;
		}
		if (config.directProcess !== undefined) {
			sets.push("direct_process = @directProcess");
			params.directProcess = config.directProcess ? 1 : 0;
		}
		if (config.elevationMethod !== undefined) {
			sets.push("elevated = @elevated", "elevation_method = @elevationMethod");
			params.elevated = config.elevationMethod === null ? 0 : 1;
			params.elevationMethod = config.elevationMethod;
		}
		if (config.launchProfileId !== undefined) {
			sets.push("launch_profile_id = @launchProfileId");
			params.launchProfileId = config.launchProfileId;
		}

		if (sets.length === 0) return false;

		const now = new Date().toISOString();
		sets.push("updated_at = @updatedAt");
		params.updatedAt = now;

		const result = this.db
			.prepare(`UPDATE channels SET ${sets.join(", ")} WHERE id = @id`)
			.run(params);
		return result.changes > 0;
	}

	deleteChannel(id: string): void {
		this.db.prepare("DELETE FROM cache_index WHERE channel_id = ?").run(id);
		this.db.prepare("DELETE FROM channels WHERE id = ?").run(id);
	}

	// ─── Profile JSON helpers ─────────────────────────────────────────────────

	getChannelProfile(id: string): string | null {
		const row = this.db.prepare("SELECT profile_json FROM channels WHERE id = ?").get(id) as
			| { profile_json: string | null }
			| undefined;
		return row?.profile_json ?? null;
	}

	updateChannelProfile(id: string, profileJson: string | null): boolean {
		const now = new Date().toISOString();
		const result = this.db
			.prepare("UPDATE channels SET profile_json = ?, updated_at = ? WHERE id = ?")
			.run(profileJson, now, id);
		return result.changes > 0;
	}

	/** Set a channel as welcome tab for its host. Clears any previous welcome on the same host. */
	setWelcomeChannel(channelId: string): boolean {
		const row = this.db
			.prepare(
				`SELECT s.host_id FROM channels c
				 JOIN sessions s ON c.session_id = s.id
				 WHERE c.id = ?`,
			)
			.get(channelId) as { host_id: string } | undefined;
		if (!row) return false;

		const now = new Date().toISOString();
		const txn = this.db.transaction(() => {
			// Clear existing welcome for this host
			this.db
				.prepare(
					`UPDATE channels SET is_welcome = 0, updated_at = ?
					 WHERE is_welcome = 1
					   AND session_id IN (SELECT id FROM sessions WHERE host_id = ?)`,
				)
				.run(now, row.host_id);
			// Set new welcome
			this.db
				.prepare("UPDATE channels SET is_welcome = 1, updated_at = ? WHERE id = ?")
				.run(now, channelId);
		});
		txn();
		return true;
	}

	/** Clear welcome status for a channel. */
	clearWelcomeChannel(channelId: string): boolean {
		const now = new Date().toISOString();
		const result = this.db
			.prepare("UPDATE channels SET is_welcome = 0, updated_at = ? WHERE id = ?")
			.run(now, channelId);
		return result.changes > 0;
	}

	/** Get the welcome channel for a host (if any). */
	getWelcomeChannel(hostId: string): Channel | undefined {
		const row = this.db
			.prepare(
				`SELECT c.* FROM channels c
				 JOIN sessions s ON c.session_id = s.id
				 WHERE s.host_id = ? AND c.is_welcome = 1
				 LIMIT 1`,
			)
			.get(hostId) as ChannelRow | undefined;
		return row ? rowToChannel(row) : undefined;
	}

	markAllChannelsDead(): number {
		const now = new Date().toISOString();
		const result = this.db
			.prepare("UPDATE channels SET status = 'dead', updated_at = ? WHERE status != 'dead'")
			.run(now);
		return result.changes;
	}

	/** Channels that were alive (not dead) when the hub last exited, with host info. */
	listAliveChannelsWithHost(): Array<{
		id: string;
		sessionId: string;
		shell: string | null;
		args: string[];
		cwd: string | null;
		cols: number;
		rows: number;
		status: string;
		hostId: string;
		hostType: string;
		directProcess: boolean;
		dynamicTitle: string | null;
		processTitle: string | null;
	}> {
		const rows = this.db
			.prepare(
				`SELECT c.id, c.session_id, c.shell, c.args, c.cwd, c.cols, c.rows,
				        c.status, c.direct_process, c.dynamic_title, c.process_title,
				        s.host_id, h.type AS host_type
				 FROM channels c
				 JOIN sessions s ON c.session_id = s.id
				 JOIN hosts h ON s.host_id = h.id
				 WHERE c.status != 'dead'`,
			)
			.all() as Array<{
			id: string;
			session_id: string;
			shell: string;
			args: string;
			cwd: string | null;
			cols: number;
			rows: number;
			status: string;
			direct_process: number;
			dynamic_title: string | null;
			process_title: string | null;
			host_id: string;
			host_type: string;
		}>;
		return rows.map((r) => {
			let args: string[] = [];
			try {
				args = JSON.parse(r.args) as string[];
			} catch {
				// ignore
			}
			return {
				id: r.id,
				sessionId: r.session_id,
				shell: r.shell === NO_SHELL ? null : r.shell,
				args,
				cwd: r.cwd,
				cols: r.cols,
				rows: r.rows,
				status: r.status,
				hostId: r.host_id,
				hostType: r.host_type,
				directProcess: r.direct_process === 1,
				dynamicTitle: r.dynamic_title,
				processTitle: r.process_title,
			};
		});
	}

	/** Mark all non-dead channels for a host as orphan. */
	markHostChannelsOrphan(hostId: string): number {
		const now = new Date().toISOString();
		const result = this.db
			.prepare(
				`UPDATE channels SET status = 'orphan', updated_at = ?
				 WHERE status != 'dead'
				   AND session_id IN (SELECT id FROM sessions WHERE host_id = ?)`,
			)
			.run(now, hostId);
		return result.changes;
	}

	/** Dead channels whose updated_at is older than `before` (ISO 8601). */
	listStaleDeadChannelIds(before: string): string[] {
		return this.db
			.prepare(
				"SELECT id FROM channels WHERE status = 'dead' AND end_reason IS NOT 'ssh_daemon_detached' AND updated_at < ?",
			)
			.all(before)
			.map((r) => (r as { id: string }).id);
	}

	// ─── Cache Index ─────────────────────────────────────────────────────────

	updateCacheIndex(channelId: string, snapshotChunkId: string, lastSeq: number): void {
		const now = new Date().toISOString();
		this.db
			.prepare(
				`INSERT INTO cache_index (channel_id, last_snapshot_chunk_id, last_seq, last_seen_at)
				VALUES (?, ?, ?, ?)
				ON CONFLICT(channel_id) DO UPDATE SET
					last_snapshot_chunk_id = excluded.last_snapshot_chunk_id,
					last_seq = excluded.last_seq,
					last_seen_at = excluded.last_seen_at`,
			)
			.run(channelId, snapshotChunkId, lastSeq, now);
	}
}
