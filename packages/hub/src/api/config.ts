import type { ConfigChangedMessage, TerminalProfile } from "@lasterm/shared";
import {
	DEFAULT_PROFILE,
	ELEVATION_CONFIG_KEYS,
	ELEVATION_METHODS_DARWIN,
	ELEVATION_METHODS_LINUX,
	ELEVATION_METHODS_WINDOWS,
	HOST_ONLY_PROFILE_KEYS,
	isAppActionId,
	isFilesColumns,
	isFilesColumnWidth,
	isHostRailBadgeSize,
	isHostRailColumns,
	isPlainObject,
	isTransferPanelWidth,
	LOGGING_SETTINGS_KEYS,
	LOGGING_SETTINGS_VALIDATORS,
	SSH_CONFIG_KEYS,
	TERMINAL_PROFILE_KEYS,
	TERMINAL_PROFILE_VALIDATORS,
	TRANSFER_CONFIG_VALIDATORS,
	UI_CONFIG_SECTIONS,
	UI_SECTION_KEYS,
} from "@lasterm/shared";
import type { FastifyInstance } from "fastify";
import type { ConfigResolver } from "../config.js";
import { KeybindingError } from "../config-keybindings.js";
import type { MetaDAL } from "../storage/meta.js";
import type { AnnounceHostsChange } from "./hosts-changed.js";

interface ProfilePatchBody {
	profile: Partial<TerminalProfile>;
}

const APPEARANCE_KEYS = ["theme", "autoSwitch", "opacity", "scrollbar"] as const;

/**
 * The values `PUT /api/config/ui` accepts, by section and key; a key without an
 * entry is stored as given. Each rule is unit-tested in `config.spec.ts`, and
 * the route keeps one test proving it consults this table.
 */
export const UI_VALUE_VALIDATORS: Record<string, Record<string, (v: unknown) => boolean>> = {
	tabs: {
		closeButton: (v) => typeof v === "boolean",
		newTabPosition: (v) => v === "end" || v === "afterActive",
		confirmCloseAll: (v) => typeof v === "boolean",
		confirmCloseOthers: (v) => typeof v === "boolean",
		scope: (v) => v === "global" || v === "perHost",
		hostMarker: (v) => v === "dot" || v === "initials" || v === "edge" || v === "none",
	},
	panes: {
		maxPanes: (v) => typeof v === "number" && Number.isInteger(v) && v >= 1,
		keepEnded: (v) => typeof v === "boolean",
	},
	channels: {
		defaultGroupName: (v) => typeof v === "string",
		autoGroup: (v) => v === "none" || v === "first",
	},
	startup: {
		autoOpenWelcome: (v) => typeof v === "boolean",
	},
	title: {
		source: (v) => v === "dynamic" || v === "static" || v === "process",
		staticTitle: (v) => typeof v === "string",
		maxLength: (v) => typeof v === "number" && Number.isInteger(v) && v >= 1,
		truncation: (v) => v === "end" || v === "middle" || v === "start",
		prefix: (v) => typeof v === "string",
		windowTitle: (v) => typeof v === "boolean",
		windowFormat: (v) => typeof v === "string",
	},
	search: {
		position: (v) => v === "top-right" || v === "bottom-right" || v === "bottom-bar",
		highlightOnClose: (v) => v === "clear" || v === "fade" || v === "persist",
		historySize: (v) => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 100,
	},
	layout: {
		hostRailColumns: isHostRailColumns,
		hostRailBadgeSize: isHostRailBadgeSize,
		sidebarWidth: (v) => typeof v === "number" && Number.isInteger(v) && v >= 0,
		transferPanelWidth: isTransferPanelWidth,
		filesColumns: isFilesColumns,
		filesSizeWidth: isFilesColumnWidth,
		filesModifiedWidth: isFilesColumnWidth,
		filesModeWidth: isFilesColumnWidth,
		filesOwnerWidth: isFilesColumnWidth,
	},
	keyboard: {
		keyHints: (v) => typeof v === "boolean",
	},
	transfer: { ...TRANSFER_CONFIG_VALIDATORS },
	experimental: {
		fileTransfer: (v) => typeof v === "boolean",
	},
};

/**
 * The values a terminal profile accepts, by key, in the routes that consult
 * it: `PUT /api/config/global`, a host's or a channel's profile `PATCH`, and
 * a host's `profile_json` on `POST` and `PUT /api/hosts` (#848), and a launch
 * profile's `profile_overrides` on `POST` and `PUT /api/launch-profiles`
 * (#916). A key
 * without an entry is stored as given; `null`, which removes a key, is never
 * asked about. Each rule is unit-tested in `config.spec.ts`, and each route
 * keeps one test proving it consults this table.
 */
export const TERMINAL_VALUE_VALIDATORS: Record<string, (v: unknown) => boolean> = {
	...TERMINAL_PROFILE_VALIDATORS,
};

type ProfileScope = "global" | "host" | "channel";

/**
 * What is wrong with the values of a terminal profile written at `scope`, or
 * null: a key a terminal's profile never holds (`HOST_ONLY_PROFILE_KEYS`), or a
 * value `TERMINAL_VALUE_VALIDATORS` refuses. Keys are checked against the
 * whitelist before.
 */
export function profileValueError(
	profile: Record<string, unknown>,
	scope: ProfileScope,
): { code: "VALIDATION_ERROR" | "INVALID_VALUE"; message: string } | null {
	for (const [key, value] of Object.entries(profile)) {
		if (value === null) continue;
		if (scope === "channel" && HOST_ONLY_PROFILE_KEYS.includes(key)) {
			return {
				code: "VALIDATION_ERROR",
				message: `"${key}" is set globally or for a host, not for one terminal`,
			};
		}
		const valid = TERMINAL_VALUE_VALIDATORS[key];
		if (valid !== undefined && !valid(value)) {
			return {
				code: "INVALID_VALUE",
				message: `Invalid value for "${key}": ${JSON.stringify(value)}`,
			};
		}
	}
	return null;
}

/** How deep a profile value may nest objects and arrays, the member's own value being level 1. */
export const MAX_PROFILE_VALUE_DEPTH = 32;

/** Why a value cannot be stored as JSON as it is, walking no deeper than the bound. */
function valueShapeProblem(value: unknown, level: number): string | null {
	if (typeof value === "number") return Number.isFinite(value) ? null : "numbers must be finite";
	if (typeof value !== "object" || value === null) return null;
	if (level > MAX_PROFILE_VALUE_DEPTH) {
		return `nested more than ${MAX_PROFILE_VALUE_DEPTH} levels deep`;
	}
	for (const item of Array.isArray(value) ? value : Object.values(value)) {
		const problem = valueShapeProblem(item, level + 1);
		if (problem !== null) return problem;
	}
	return null;
}

/**
 * What in a profile about to be stored would not come back as written, or null.
 * `JSON.parse` reads `1e400` as `Infinity`, which `JSON.stringify` writes as
 * `null`, and `JSON.stringify` throws on a value nested some thousands deep,
 * which a request body can hold (#848). The walk stops at the bound.
 */
export function profileShapeError(
	profile: Record<string, unknown>,
): { code: "INVALID_VALUE"; message: string } | null {
	for (const [key, value] of Object.entries(profile)) {
		const problem = valueShapeProblem(value, 1);
		if (problem !== null) {
			return { code: "INVALID_VALUE", message: `Invalid value for "${key}": ${problem}` };
		}
	}
	return null;
}

/**
 * The check the writes of a host's or a channel's profile go through (#848):
 * the two profile PATCH routes, and a host's `profile_json` on POST and PUT.
 * `PUT /api/config/global`, which writes `config.toml`, keeps its own key
 * check and `profileValueError`, with no shape check. `written` holds the
 * members the request sets, `null` for one it removes; `result`, the profile as
 * it will be stored. In this order: each written key against
 * `TERMINAL_PROFILE_KEYS` (or `extraKeys`), the shape of `result`, then the
 * values of the written terminal keys (`profileValueError`), whose message
 * quotes a value the shape check has already bounded.
 */
export function profileFieldsError(
	written: Record<string, unknown>,
	result: Record<string, unknown>,
	scope: ProfileScope,
	extraKeys: readonly string[] = [],
): { code: "VALIDATION_ERROR" | "INVALID_VALUE"; message: string } | null {
	for (const key of Object.keys(written)) {
		if (!(TERMINAL_PROFILE_KEYS as readonly string[]).includes(key) && !extraKeys.includes(key)) {
			return { code: "VALIDATION_ERROR", message: `Unknown profile key: ${key}` };
		}
	}
	const shapeError = profileShapeError(result);
	if (shapeError !== null) return shapeError;
	const terminal = Object.fromEntries(
		Object.entries(written).filter(([key]) => !extraKeys.includes(key)),
	);
	return profileValueError(terminal, scope);
}

/**
 * The profile a PATCH leaves: the stored one, each member of the patch over it,
 * and a `null` removing its key. A stored profile that is not an object, which
 * an earlier version's POST or PUT could store, is none: spread, it would turn
 * into "0", "1"… keys (#848).
 */
function mergeProfile(
	storedRaw: string | null,
	patch: Record<string, unknown>,
): Record<string, unknown> {
	const parsed: unknown = storedRaw ? JSON.parse(storedRaw) : {};
	const stored = isPlainObject(parsed) ? parsed : {};
	const merged: Record<string, unknown> = { ...stored, ...patch };
	for (const [key, value] of Object.entries(patch)) {
		if (value === null) delete merged[key];
	}
	return merged;
}

export function registerConfigRoutes(
	server: FastifyInstance,
	metaDal: MetaDAL,
	configResolver: ConfigResolver,
	sessionManager?: {
		broadcastDisplayTitles(): void;
		broadcastToAllClients(msg: ConfigChangedMessage): void;
	},
	/**
	 * A host's profile is a column of the host, in the list every client holds
	 * and reads it from: its write is a change of the hosts too (#783).
	 */
	announceHostsChange: AnnounceHostsChange = () => {},
): void {
	/** Tell every client a scope changed, so each re-reads it (#479). */
	const announce = (change: Omit<ConfigChangedMessage, "type">): void => {
		sessionManager?.broadcastToAllClients({ type: "CONFIG_CHANGED", ...change });
	};

	// GET /api/config/defaults — Layer 1 built-in defaults
	server.get("/api/config/defaults", async () => {
		return DEFAULT_PROFILE;
	});

	// GET /api/config/ui — UI behavioral configuration
	server.get("/api/config/ui", async () => {
		return { ...configResolver.uiConfig, keybindings: configResolver.keybindings };
	});

	server.put("/api/config/keybindings", async (request, reply) => {
		const body = request.body;
		if (
			!isPlainObject(body) ||
			typeof body.id !== "string" ||
			!isAppActionId(body.id) ||
			(body.value !== null && (typeof body.value !== "string" || body.value.length > 32))
		) {
			return reply.code(400).send({
				error: {
					code: "VALIDATION_ERROR",
					message: "Expected a known shortcut action and a chord, none or null.",
				},
			});
		}
		try {
			configResolver.saveKeybinding(body.id, body.value);
		} catch (error) {
			if (!(error instanceof KeybindingError)) throw error;
			return reply.code(error.status).send({
				error: { code: "KEYBINDING_REFUSED", message: error.message },
			});
		}
		announce({ scope: "ui", uiSection: "keybindings" });
		return { ok: true };
	});

	// GET /api/config/cascade?host_id=X&channel_id=Y — full 4-layer cascade
	server.get<{
		Querystring: { host_id?: string; channel_id?: string };
	}>("/api/config/cascade", async (request) => {
		const { host_id, channel_id } = request.query;
		return configResolver.getCascade(host_id, channel_id);
	});

	// PUT /api/config/global — write terminal keys to config.toml
	server.put<{ Body: { terminal?: Record<string, unknown> } }>(
		"/api/config/global",
		async (request, reply) => {
			const body = request.body as Record<string, unknown> | null;
			const terminal = body?.terminal;
			if (!terminal || typeof terminal !== "object") {
				return reply.code(400).send({
					error: { code: "VALIDATION_ERROR", message: "body.terminal must be an object" },
				});
			}

			for (const key of Object.keys(terminal as Record<string, unknown>)) {
				if (!(TERMINAL_PROFILE_KEYS as readonly string[]).includes(key)) {
					return reply.code(400).send({
						error: { code: "VALIDATION_ERROR", message: `Unknown terminal key: ${key}` },
					});
				}
			}
			const valueError = profileValueError(terminal as Record<string, unknown>, "global");
			if (valueError !== null) return reply.code(400).send({ error: valueError });

			for (const [key, value] of Object.entries(terminal as Record<string, unknown>)) {
				await configResolver.saveGlobalTerminal(key, value);
			}

			announce({ scope: "global" });
			return { ok: true };
		},
	);

	// PUT /api/config/ui — write UI section keys to config.toml
	server.put<{ Body: Record<string, Record<string, unknown>> }>(
		"/api/config/ui",
		async (request, reply) => {
			const body = request.body as Record<string, unknown> | null;
			if (!body || typeof body !== "object") {
				return reply.code(400).send({
					error: { code: "VALIDATION_ERROR", message: "body must be an object" },
				});
			}

			for (const section of Object.keys(body)) {
				if (!(UI_CONFIG_SECTIONS as readonly string[]).includes(section)) {
					return reply.code(400).send({
						error: {
							code: "VALIDATION_ERROR",
							message: `Unknown UI section: ${section}`,
						},
					});
				}
				const sectionData = body[section];
				if (typeof sectionData !== "object" || sectionData === null) continue;

				// Validate individual keys within the section
				const allowedKeys = UI_SECTION_KEYS[section];
				if (allowedKeys) {
					for (const [key, value] of Object.entries(sectionData as Record<string, unknown>)) {
						if (!allowedKeys.includes(key)) {
							return reply.code(400).send({
								error: {
									code: "VALIDATION_ERROR",
									message: `Unknown key "${key}" in UI section "${section}"`,
								},
							});
						}
						const validator = UI_VALUE_VALIDATORS[section]?.[key];
						if (validator && !validator(value)) {
							return reply.code(400).send({
								error: {
									code: "INVALID_VALUE",
									message: `Invalid value for "${section}.${key}": ${JSON.stringify(value)}`,
								},
							});
						}
					}
				}

				for (const [key, value] of Object.entries(sectionData as Record<string, unknown>)) {
					await configResolver.saveGlobalUi(section, key, value);
				}
			}

			// Re-broadcast displayTitles if the title config section was changed
			if (sessionManager && Object.keys(body).includes("title")) {
				sessionManager.broadcastDisplayTitles();
			}

			announce({ scope: "ui" });
			return { ok: true };
		},
	);

	// PUT /api/config/appearance — write appearance keys to config.toml
	server.put("/api/config/appearance", async (request, reply) => {
		const body = request.body as Record<string, unknown> | null;
		if (!body || typeof body !== "object") {
			return reply.code(400).send({
				error: { code: "VALIDATION_ERROR", message: "body must be an object" },
			});
		}

		for (const key of Object.keys(body)) {
			if (!(APPEARANCE_KEYS as readonly string[]).includes(key)) {
				return reply.code(400).send({
					error: {
						code: "VALIDATION_ERROR",
						message: `Unknown appearance key: ${key}`,
					},
				});
			}
		}

		for (const [key, value] of Object.entries(body)) {
			if (typeof value === "object" && value !== null && !Array.isArray(value)) {
				// Nested object (autoSwitch, opacity, scrollbar) — write each sub-key
				for (const [subKey, subValue] of Object.entries(value as Record<string, unknown>)) {
					await configResolver.saveGlobalKey(`appearance.${key}`, subKey, subValue);
				}
			} else {
				// Flat key (theme)
				await configResolver.saveGlobalKey("appearance", key, value);
			}
		}

		announce({ scope: "appearance" });
		return { ok: true };
	});

	// GET /api/hosts/:id/profile — read raw host profile_json
	server.get<{ Params: { id: string } }>("/api/hosts/:id/profile", async (request, reply) => {
		const { id } = request.params;
		const host = metaDal.getHost(id);
		if (!host) {
			return reply.code(404).send({
				error: { code: "NOT_FOUND", message: "Host not found" },
			});
		}
		const profileRaw = metaDal.getHostProfile(id);
		return { profile: profileRaw ? JSON.parse(profileRaw) : {} };
	});

	// PATCH /api/hosts/:id/profile — update host Layer 3 profile
	server.patch<{ Params: { id: string }; Body: ProfilePatchBody }>(
		"/api/hosts/:id/profile",
		async (request, reply) => {
			const { id } = request.params;

			const host = metaDal.getHost(id);
			if (!host) {
				return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Host not found" } });
			}

			const body: unknown = request.body;
			if (!isPlainObject(body)) {
				return reply.code(400).send({
					error: { code: "VALIDATION_ERROR", message: "body must be an object" },
				});
			}
			const { profile } = body;
			if (!isPlainObject(profile)) {
				return reply.code(400).send({
					error: { code: "VALIDATION_ERROR", message: "body.profile must be an object" },
				});
			}

			const merged = mergeProfile(metaDal.getHostProfile(id), profile);
			const profileError = profileFieldsError(profile, merged, "host");
			if (profileError !== null) return reply.code(400).send({ error: profileError });
			metaDal.updateHostProfile(id, JSON.stringify(merged));

			announce({ scope: "host", hostId: id });
			announceHostsChange("hosts");
			return reply.code(200).send({ ok: true });
		},
	);

	// GET /api/channels/:id/profile — read raw channel profile_json
	server.get<{ Params: { id: string } }>("/api/channels/:id/profile", async (request, reply) => {
		const { id } = request.params;
		const channel = metaDal.getChannel(id);
		if (!channel) {
			return reply.code(404).send({
				error: { code: "NOT_FOUND", message: "Channel not found" },
			});
		}
		const profileRaw = metaDal.getChannelProfile(id);
		return { profile: profileRaw ? JSON.parse(profileRaw) : {} };
	});

	// GET /api/config/ssh — read the SSH section
	server.get("/api/config/ssh", async () => {
		return configResolver.sshConfig;
	});

	// PUT /api/config/ssh — write SSH keys to config.toml
	server.put("/api/config/ssh", async (request, reply) => {
		const body = request.body as Record<string, unknown> | null;
		if (!body || typeof body !== "object") {
			return reply.code(400).send({
				error: { code: "VALIDATION_ERROR", message: "body must be an object" },
			});
		}

		for (const [key, value] of Object.entries(body)) {
			if (!(SSH_CONFIG_KEYS as readonly string[]).includes(key)) {
				return reply.code(400).send({
					error: { code: "VALIDATION_ERROR", message: `Unknown ssh key: ${key}` },
				});
			}
			if (typeof value !== "boolean") {
				return reply.code(400).send({
					error: { code: "VALIDATION_ERROR", message: `ssh.${key} must be a boolean` },
				});
			}
		}

		for (const [key, value] of Object.entries(body)) {
			// saveGlobalKey reloads the file, so the getter below answers with
			// what was just written.
			await configResolver.saveGlobalKey("ssh", key, value);
		}
		return configResolver.sshConfig;
	});

	// GET /api/config/logging — what Settings edits of [logging]
	server.get("/api/config/logging", async () => {
		return configResolver.loggingSettings;
	});

	// PUT /api/config/logging — write those keys to config.toml. They reach the
	// agent daemons this hub starts from then on, not those already running.
	server.put("/api/config/logging", async (request, reply) => {
		const body = request.body as Record<string, unknown> | null;
		if (!body || typeof body !== "object" || Array.isArray(body)) {
			return reply.code(400).send({
				error: { code: "VALIDATION_ERROR", message: "body must be an object" },
			});
		}

		for (const [key, value] of Object.entries(body)) {
			if (!(LOGGING_SETTINGS_KEYS as readonly string[]).includes(key)) {
				return reply.code(400).send({
					error: { code: "VALIDATION_ERROR", message: `Unknown logging key: ${key}` },
				});
			}
			const valid = LOGGING_SETTINGS_VALIDATORS[key as (typeof LOGGING_SETTINGS_KEYS)[number]];
			if (!valid(value)) {
				return reply.code(400).send({
					error: {
						code: "INVALID_VALUE",
						message: `Invalid value for "logging.${key}": ${JSON.stringify(value)}`,
					},
				});
			}
		}

		for (const [key, value] of Object.entries(body)) {
			// `agentFilesKept` is written `agent_files_kept`; the write reloads
			// the file, so the getter answers with what was just written.
			await configResolver.saveGlobalKey("logging", key, value);
		}
		return configResolver.loggingSettings;
	});

	// GET /api/config/elevation — read current elevation config
	server.get("/api/config/elevation", async () => {
		return configResolver.elevationConfig;
	});

	// PUT /api/config/elevation — write elevation keys to config.toml
	server.put("/api/config/elevation", async (request, reply) => {
		const body = request.body as Record<string, unknown> | null;
		if (!body || typeof body !== "object") {
			return reply.code(400).send({
				error: { code: "VALIDATION_ERROR", message: "body must be an object" },
			});
		}

		for (const key of Object.keys(body)) {
			if (!(ELEVATION_CONFIG_KEYS as readonly string[]).includes(key)) {
				return reply.code(400).send({
					error: {
						code: "VALIDATION_ERROR",
						message: `Unknown elevation key: ${key}`,
					},
				});
			}
		}

		for (const [key, value] of Object.entries(body)) {
			if (key === "methodLinux") {
				if (
					typeof value !== "string" ||
					!(ELEVATION_METHODS_LINUX as readonly string[]).includes(value)
				) {
					return reply.code(400).send({
						error: {
							code: "INVALID_VALUE",
							message: `Invalid value for "${key}": must be one of ${ELEVATION_METHODS_LINUX.join(", ")}`,
						},
					});
				}
			} else if (key === "methodDarwin") {
				if (
					typeof value !== "string" ||
					!(ELEVATION_METHODS_DARWIN as readonly string[]).includes(value)
				) {
					return reply.code(400).send({
						error: {
							code: "INVALID_VALUE",
							message: `Invalid value for "${key}": must be one of ${ELEVATION_METHODS_DARWIN.join(", ")}`,
						},
					});
				}
			} else if (key === "methodWindows") {
				if (
					typeof value !== "string" ||
					!(ELEVATION_METHODS_WINDOWS as readonly string[]).includes(value)
				) {
					return reply.code(400).send({
						error: {
							code: "INVALID_VALUE",
							message: `Invalid value for "methodWindows": must be one of ${ELEVATION_METHODS_WINDOWS.join(", ")}`,
						},
					});
				}
			} else if (
				key === "customCommandLinux" ||
				key === "customCommandDarwin" ||
				key === "customCommandWindows"
			) {
				if (typeof value !== "string" || value.length === 0) {
					return reply.code(400).send({
						error: {
							code: "INVALID_VALUE",
							message: `Invalid value for "${key}": must be a non-empty string`,
						},
					});
				}
			}
			await configResolver.saveGlobalKey("elevation", key, value);
		}

		return { ok: true };
	});

	// PATCH /api/channels/:id/profile — update channel Layer 4 profile
	server.patch<{ Params: { id: string }; Body: ProfilePatchBody }>(
		"/api/channels/:id/profile",
		async (request, reply) => {
			const { id } = request.params;

			const channel = metaDal.getChannel(id);
			if (!channel) {
				return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Channel not found" } });
			}

			const body: unknown = request.body;
			if (!isPlainObject(body)) {
				return reply.code(400).send({
					error: { code: "VALIDATION_ERROR", message: "body must be an object" },
				});
			}
			const { profile } = body;
			if (!isPlainObject(profile)) {
				return reply.code(400).send({
					error: { code: "VALIDATION_ERROR", message: "body.profile must be an object" },
				});
			}

			const merged = mergeProfile(metaDal.getChannelProfile(id), profile);
			const profileError = profileFieldsError(profile, merged, "channel");
			if (profileError !== null) return reply.code(400).send({ error: profileError });
			metaDal.updateChannelProfile(id, JSON.stringify(merged));

			announce({ scope: "channel", channelId: id });
			return reply.code(200).send({ ok: true });
		},
	);
}
