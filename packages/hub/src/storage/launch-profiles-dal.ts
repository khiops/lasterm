import type {
	HostLaunchProfileOverride,
	LaunchProfile,
	LaunchProfileMode,
	SupportedOs,
} from "@lasterm/shared";
import { generateId, isValidEnv } from "@lasterm/shared";
import type { Database } from "./sqlite.js";

// ─── Row types ───────────────────────────────────────────────────────────────

// ─── Launch Profile row types ────────────────────────────────────────────────
interface LaunchProfileRow {
	id: string;
	name: string;
	shell: string;
	args_json: string | null;
	cwd: string | null;
	env_json: string | null;
	mode: string;
	elevated: number;
	supported_os: string;
	icon_type: string;
	icon_value: string | null;
	color: string | null;
	profile_overrides_json: string | null;
	sort_order: number;
	created_at: string;
	updated_at: string;
	/** 1: the profile's PowerShell reports its directory (#839). */
	report_directory: number;
}

/** The fields of a launch profile that may be empty. */
type ClearableField = "args" | "cwd" | "env" | "iconValue" | "color" | "profileOverrides";

/**
 * What updateLaunchProfile changes. A field left out stays as stored; null on a
 * field that may be empty stores none, which is how a client clears it (#665).
 */
export type LaunchProfileUpdate = Partial<Omit<LaunchProfile, ClearableField>> & {
	[K in ClearableField]?: NonNullable<LaunchProfile[K]> | null;
};

interface HostLaunchProfileRow {
	host_id: string;
	profile_id: string;
	override_type: string;
	sort_order: number | null;
	set_by_user: number;
}

// Shared by the host menu and the indexed admission of a named Explorer choice.
const HOST_PROFILE_SELECTION = `FROM launch_profiles p
	LEFT JOIN host_launch_profiles hlp ON p.id = hlp.profile_id AND hlp.host_id = ?
	WHERE (
		hlp.override_type IN ('pin', 'default')
		OR (p.supported_os IN ('any', ?) AND (hlp.override_type IS NULL OR hlp.override_type != 'hide'))
	)`;

const HOST_PROFILE_ORDER = `ORDER BY
	CASE WHEN hlp.override_type = 'default' THEN 0 ELSE 1 END,
	COALESCE(hlp.sort_order, p.sort_order),
	p.name`;

const EXPLORER_LABEL_UNITS = 100;

function boundedLabel(label: string, units: number): string {
	return label
		.slice(0, units)
		.replace(/[\uD800-\uDBFF]$/, "")
		.trimEnd();
}

// ─── Row mapper ──────────────────────────────────────────────────────────────

function rowToLaunchProfile(row: LaunchProfileRow): LaunchProfile;
function rowToLaunchProfile(row: LaunchProfileRow, strict: true): LaunchProfile | undefined;
function rowToLaunchProfile(row: LaunchProfileRow, strict = false): LaunchProfile | undefined {
	const profile: LaunchProfile = {
		id: row.id,
		name: row.name,
		shell: row.shell,
		mode: row.mode as LaunchProfileMode,
		elevated: row.elevated !== 0,
		supportedOs: row.supported_os as SupportedOs,
		iconType: row.icon_type as LaunchProfile["iconType"],
		reportDirectory: row.report_directory !== 0,
		sortOrder: row.sort_order,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
	if (row.args_json != null) {
		try {
			const parsed = JSON.parse(row.args_json) as string[];
			if (strict && (!Array.isArray(parsed) || !parsed.every((arg) => typeof arg === "string"))) {
				return undefined;
			}
			if (parsed.length > 0) profile.args = parsed;
		} catch {
			if (strict) return undefined;
		}
	}
	if (row.cwd != null) profile.cwd = row.cwd;
	if (row.env_json != null) {
		try {
			const parsed = JSON.parse(row.env_json) as Record<string, string>;
			// A named launch must keep the entire selected environment. The
			// agent otherwise discards names or values it cannot represent.
			if (
				strict &&
				(parsed === null ||
					!isValidEnv(parsed) ||
					Object.entries(parsed).some(
						([name, value]) =>
							name === "" || name.includes("=") || name.includes("\0") || value.includes("\0"),
					))
			) {
				return undefined;
			}
			profile.env = parsed;
		} catch {
			if (strict) return undefined;
		}
	}
	if (row.icon_value != null) profile.iconValue = row.icon_value;
	if (row.color != null) profile.color = row.color;
	if (row.profile_overrides_json != null) {
		try {
			// Cast via unknown to avoid exactOptionalPropertyTypes constraint on `| undefined`
			profile.profileOverrides = JSON.parse(row.profile_overrides_json) as NonNullable<
				LaunchProfile["profileOverrides"]
			>;
		} catch {
			// ignore malformed JSON
		}
	}
	return profile;
}

function rowToHostOverride(row: HostLaunchProfileRow): HostLaunchProfileOverride {
	const result: HostLaunchProfileOverride = {
		hostId: row.host_id,
		profileId: row.profile_id,
		overrideType: row.override_type as HostLaunchProfileOverride["overrideType"],
		setByUser: row.set_by_user !== 0,
	};
	if (row.sort_order != null) result.sortOrder = row.sort_order;
	return result;
}

/**
 * A profile of a host's menu, with the host's override of it, if any: whether
 * it is pinned, hidden or the default, and whether the user set that (#802)
 * or the hub did from what the host's agent reported.
 */
export type HostMenuProfile = LaunchProfile & {
	overrideType?: string;
	setByUser?: boolean;
	effectiveSort: number;
};

// ─── LaunchProfilesDAL ───────────────────────────────────────────────────────

export class LaunchProfilesDAL {
	private changed?: () => void;

	onChanged(listener: () => void): void {
		this.changed = listener;
	}

	constructor(private db: Database) {}

	// ─── Launch Profiles ─────────────────────────────────────────────────────

	createLaunchProfile(input: Omit<LaunchProfile, "id" | "createdAt" | "updatedAt">): LaunchProfile {
		const now = new Date().toISOString();
		const id = generateId();

		this.db
			.prepare(
				`INSERT INTO launch_profiles (
				id, name, shell, args_json, cwd, env_json, mode, elevated,
				supported_os, icon_type, icon_value, color, profile_overrides_json,
				sort_order, created_at, updated_at, report_directory
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				id,
				input.name,
				input.shell,
				input.args && input.args.length > 0 ? JSON.stringify(input.args) : null,
				input.cwd ?? null,
				input.env ? JSON.stringify(input.env) : null,
				input.mode,
				input.elevated ? 1 : 0,
				input.supportedOs,
				input.iconType,
				input.iconValue ?? null,
				input.color ?? null,
				input.profileOverrides ? JSON.stringify(input.profileOverrides) : null,
				input.sortOrder,
				now,
				now,
				input.reportDirectory ? 1 : 0,
			);

		const profile = this.getLaunchProfile(id) as LaunchProfile;
		this.changed?.();
		return profile;
	}

	getLaunchProfile(id: string): LaunchProfile | undefined {
		const row = this.db.prepare("SELECT * FROM launch_profiles WHERE id = ?").get(id) as
			| LaunchProfileRow
			| undefined;
		return row ? rowToLaunchProfile(row) : undefined;
	}

	getLaunchProfileByName(name: string): LaunchProfile | undefined {
		const row = this.db
			.prepare("SELECT * FROM launch_profiles WHERE name = ? COLLATE NOCASE")
			.get(name) as LaunchProfileRow | undefined;
		return row ? rowToLaunchProfile(row) : undefined;
	}

	listLaunchProfiles(limit?: number, offset?: number): LaunchProfile[] {
		const rows = (
			limit !== undefined
				? this.db
						.prepare(
							"SELECT * FROM launch_profiles ORDER BY sort_order ASC, name ASC LIMIT ? OFFSET ?",
						)
						.all(limit, offset ?? 0)
				: this.db.prepare("SELECT * FROM launch_profiles ORDER BY sort_order ASC, name ASC").all()
		) as LaunchProfileRow[];
		return rows.map((row) => rowToLaunchProfile(row));
	}

	countLaunchProfiles(): number {
		const row = this.db.prepare("SELECT COUNT(*) AS n FROM launch_profiles").get() as { n: number };
		return row.n;
	}

	updateLaunchProfile(id: string, updates: LaunchProfileUpdate): LaunchProfile | undefined {
		const existing = this.getLaunchProfile(id);
		if (!existing) return undefined;

		const now = new Date().toISOString();

		const fieldMap: Record<string, string> = {
			name: "name",
			shell: "shell",
			cwd: "cwd",
			mode: "mode",
			elevated: "elevated",
			supportedOs: "supported_os",
			iconType: "icon_type",
			iconValue: "icon_value",
			color: "color",
			sortOrder: "sort_order",
			reportDirectory: "report_directory",
		};

		const setClauses: string[] = ["updated_at = ?"];
		const values: unknown[] = [now];

		for (const [camel, snake] of Object.entries(fieldMap)) {
			if (camel in updates) {
				setClauses.push(`${snake} = ?`);
				const val = updates[camel as keyof LaunchProfile];
				if (camel === "elevated" || camel === "reportDirectory") {
					values.push(val ? 1 : 0);
				} else {
					values.push(val !== undefined ? val : null);
				}
			}
		}

		if ("args" in updates) {
			setClauses.push("args_json = ?");
			values.push(updates.args && updates.args.length > 0 ? JSON.stringify(updates.args) : null);
		}
		if ("env" in updates) {
			setClauses.push("env_json = ?");
			values.push(updates.env ? JSON.stringify(updates.env) : null);
		}
		if ("profileOverrides" in updates) {
			setClauses.push("profile_overrides_json = ?");
			values.push(updates.profileOverrides ? JSON.stringify(updates.profileOverrides) : null);
		}

		values.push(id);
		this.db
			.prepare(`UPDATE launch_profiles SET ${setClauses.join(", ")} WHERE id = ?`)
			.run(...values);

		if ("name" in updates || "supportedOs" in updates || "sortOrder" in updates) this.changed?.();
		return this.getLaunchProfile(id);
	}

	deleteLaunchProfile(id: string): boolean {
		const result = this.db.prepare("DELETE FROM launch_profiles WHERE id = ?").run(id);
		if (result.changes > 0) this.changed?.();
		return result.changes > 0;
	}

	reorderLaunchProfiles(ids: string[]): void {
		const now = new Date().toISOString();
		const txn = this.db.transaction(() => {
			for (let i = 0; i < ids.length; i++) {
				this.db
					.prepare("UPDATE launch_profiles SET sort_order = ?, updated_at = ? WHERE id = ?")
					.run(i, now, ids[i]);
			}
		});
		txn();
		if (ids.length > 0) this.changed?.();
	}

	/**
	 * The host's profile menu, as `GET /api/hosts/:id/profiles` answers it and
	 * the profile menu lists it: its default profile first, then by order.
	 */
	listHostProfiles(hostId: string, hostOs: string): HostMenuProfile[] {
		const rows = this.db
			.prepare(
				`SELECT p.*, hlp.override_type, hlp.set_by_user,
				        COALESCE(hlp.sort_order, p.sort_order) AS effective_sort
				 ${HOST_PROFILE_SELECTION} ${HOST_PROFILE_ORDER}`,
			)
			.all(hostId, hostOs) as Array<
			LaunchProfileRow & {
				override_type: string | null;
				set_by_user: number | null;
				effective_sort: number;
			}
		>;

		return rows.map((row) => {
			const profile = rowToLaunchProfile(row);
			const result: HostMenuProfile = {
				...profile,
				effectiveSort: row.effective_sort,
			};
			if (row.override_type != null) {
				result.overrideType = row.override_type;
				result.setByUser = row.set_by_user !== 0;
			}
			return result;
		});
	}

	findHostMenuProfile(hostId: string, hostOs: string, id: string): LaunchProfile | undefined {
		const row = this.db
			.prepare(`SELECT p.* ${HOST_PROFILE_SELECTION} AND p.id = ?`)
			.get(hostId, hostOs, id) as LaunchProfileRow | undefined;
		return row === undefined ? undefined : rowToLaunchProfile(row, true);
	}

	listExplorerProfiles(hostId: string, hostOs: string): Pick<LaunchProfile, "id" | "name">[] {
		const rows = this.db
			.prepare(`SELECT p.id, p.name ${HOST_PROFILE_SELECTION} ${HOST_PROFILE_ORDER} LIMIT 12`)
			.all(hostId, hostOs) as Pick<LaunchProfile, "id" | "name">[];
		// Profile import predates the menu label limit. Bound the display copy
		// without rejecting the other entries or changing the profile itself.
		const normalized = rows.map(({ id, name }) => ({
			id,
			name: boundedLabel(name.replace(/\p{Cc}/gu, " ").trim(), EXPLORER_LABEL_UNITS) || "�",
		}));
		const reserved = new Set(normalized.map(({ name }) => name.toLowerCase()));
		const shown = new Set<string>();
		return normalized.map((profile) => {
			const label = profile.name.toLowerCase();
			if (!shown.has(label)) {
				shown.add(label);
				return profile;
			}
			// Leave room for the suffix and keep an existing label reserved,
			// even if it belongs to a profile later in the menu.
			for (let copy = 2; ; copy++) {
				const suffix = ` (${copy})`;
				const name = boundedLabel(profile.name, EXPLORER_LABEL_UNITS - suffix.length) + suffix;
				if (reserved.has(name.toLowerCase())) continue;
				reserved.add(name.toLowerCase());
				return { id: profile.id, name };
			}
		});
	}

	/**
	 * Set a host's override of a profile. A `default` replaces the host's
	 * default, whoever set it: a caller that must not replace the user's checks
	 * getHostDefaultOverride first (#800). `setByUser` says whose it is: the
	 * user's unless the caller says otherwise, so only the hub's own seeding
	 * writes an override that is not.
	 */
	upsertHostProfileOverride(
		hostId: string,
		profileId: string,
		overrideType: string,
		sortOrder?: number,
		setByUser = true,
	): void {
		const txn = this.db.transaction(() => {
			if (overrideType === "default") {
				// Enforce one-default-per-host invariant: remove any existing default for this host
				this.db
					.prepare(
						"DELETE FROM host_launch_profiles WHERE host_id = ? AND override_type = 'default'",
					)
					.run(hostId);
			}
			this.db
				.prepare(
					`INSERT INTO host_launch_profiles (host_id, profile_id, override_type, sort_order, set_by_user)
					 VALUES (?, ?, ?, ?, ?)
					 ON CONFLICT(host_id, profile_id) DO UPDATE SET
					     override_type = excluded.override_type,
					     sort_order = excluded.sort_order,
					     set_by_user = excluded.set_by_user`,
				)
				.run(hostId, profileId, overrideType, sortOrder ?? null, setByUser ? 1 : 0);
		});
		txn();
		this.changed?.();
	}

	deleteHostProfileOverride(hostId: string, profileId: string): boolean {
		const result = this.db
			.prepare("DELETE FROM host_launch_profiles WHERE host_id = ? AND profile_id = ?")
			.run(hostId, profileId);
		if (result.changes > 0) this.changed?.();
		return result.changes > 0;
	}

	getHostLaunchProfileOverride(
		hostId: string,
		profileId: string,
	): HostLaunchProfileOverride | undefined {
		const row = this.db
			.prepare("SELECT * FROM host_launch_profiles WHERE host_id = ? AND profile_id = ?")
			.get(hostId, profileId) as HostLaunchProfileRow | undefined;
		return row ? rowToHostOverride(row) : undefined;
	}

	/**
	 * The host's default profile override, when it has one. A profile deleted
	 * takes its overrides with it (ON DELETE CASCADE), so the profile it names
	 * exists, and a `default` lists it on the host whatever its OS.
	 */
	getHostDefaultOverride(hostId: string): HostLaunchProfileOverride | undefined {
		const row = this.db
			.prepare("SELECT * FROM host_launch_profiles WHERE host_id = ? AND override_type = 'default'")
			.get(hostId) as HostLaunchProfileRow | undefined;
		return row ? rowToHostOverride(row) : undefined;
	}
}
