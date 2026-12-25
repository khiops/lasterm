import { type Channel, isValidUlid, toSnakeCase } from "@lasterm/shared";
import type { FastifyInstance } from "fastify";
import type { SessionManager } from "../session/session-manager.js";
import type { MetaDAL } from "../storage/meta.js";
import { listedChannel } from "./listed-channel.js";

/** A dead channel a client names, with the end it heard of, if any. */
function isNamedEnd(value: unknown): value is { id: string; end_id?: string } {
	if (typeof value !== "object" || value === null) return false;
	const { id, end_id } = value as { id?: unknown; end_id?: unknown };
	return typeof id === "string" && (end_id === undefined || typeof end_id === "string");
}

export function registerChannelRoutes(
	server: FastifyInstance,
	metaDal: MetaDAL,
	sessionManager: SessionManager,
): void {
	// GET /api/channels?host_id=X: the host's channels, whichever of its sessions holds them
	server.get<{ Querystring: { host_id?: string; session_id?: string } }>(
		"/api/channels",
		async (request) => {
			const { host_id, session_id } = request.query;

			let channels: Channel[];
			if (session_id) {
				channels = metaDal.listChannels(session_id);
			} else if (host_id) {
				channels = metaDal.listChannelsOnHost(host_id);
			} else {
				channels = metaDal.listChannels();
			}

			// Every row says which host it is on, including the unfiltered listing:
			// that listing is how a client names a tab whose channel belongs to a
			// host it is not currently looking at.
			const hostOf = host_id === undefined ? metaDal.listChannelHosts() : null;

			return channels.map((ch) => {
				const row = toSnakeCase(listedChannel(ch)) as Record<string, unknown>;
				row.display_title = sessionManager.resolveDisplayTitle(ch.id);
				row.host_id = host_id ?? hostOf?.get(ch.id) ?? null;
				row.recording_id = sessionManager.recordingIdOf(ch.id);
				return row;
			});
		},
	);

	// DELETE /api/channels/dead — bulk delete all dead channels (optionally scoped to a host).
	// The answer names the ids it deleted: a client removes exactly those (#1108).
	// A dead terminal being started again is not one of them: its row is the
	// one its SPAWN_OK brings back (#1118).
	// MUST be registered before /:id routes to avoid matching as a channel ID param.
	server.delete<{ Body: { host_id?: string } }>("/api/channels/dead", async (request, reply) => {
		const { host_id } = request.body ?? {};
		return reply.code(200).send(purge(metaDal.listDeadChannelIds(host_id || undefined)));
	});

	/** Delete these dead channels, less any being started again, and answer with their ids. */
	function purge(dead: string[]) {
		const deadChannelIds = dead.filter((id) => !sessionManager.isChannelStarting(id));

		for (const id of deadChannelIds) metaDal.deleteChannel(id);
		// Their output follows in bounded batches, after the answer (#786).
		if (deadChannelIds.length > 0) void sessionManager.purgeChannelOutput(deadChannelIds);

		return { ok: true, purged: deadChannelIds.length, purged_ids: deadChannelIds };
	}

	// DELETE /api/channels/dead/named — delete the named channels that are dead. It ends none: one
	// that runs again stays, and so does one that ended again since the end the client names (#1394).
	// A path of its own: a hub without it answers 404, where it would take an unknown field of
	// /dead for none, and delete every dead channel.
	server.delete<{ Body: { channels?: unknown } }>(
		"/api/channels/dead/named",
		async (request, reply) => {
			const named = request.body?.channels;
			if (!Array.isArray(named) || !named.every(isNamedEnd)) {
				return reply.code(400).send({
					error: {
						code: "VALIDATION_ERROR",
						message: "channels must be a list of { id, end_id? }",
					},
				});
			}
			const ends = new Map(named.map((c) => [c.id, c.end_id]));
			const dead = [...ends.keys()].filter((id) => {
				const channel = metaDal.getChannel(id);
				const end = ends.get(id);
				return channel?.status === "dead" && (end === undefined || end === channel.endId);
			});
			return reply.code(200).send(purge(dead));
		},
	);

	// GET /api/channels/:id
	server.get<{ Params: { id: string } }>("/api/channels/:id", async (request, reply) => {
		const channel = metaDal.getChannel(request.params.id);
		if (!channel) {
			return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Channel not found" } });
		}
		const row = toSnakeCase(listedChannel(channel)) as Record<string, unknown>;
		row.display_title = sessionManager.resolveDisplayTitle(channel.id);
		return row;
	});

	// PATCH /api/channels/:id
	server.patch<{
		Params: { id: string };
		Body: {
			title?: string | null;
			group_id?: string | null;
			icon?: string | null;
			shell?: string | null;
			args?: string[];
			cwd?: string | null;
			direct_process?: boolean;
		};
	}>(
		"/api/channels/:id",
		{
			schema: {
				body: {
					type: "object",
					properties: {
						title: { type: ["string", "null"], minLength: 1, maxLength: 128 },
						group_id: { type: ["string", "null"] },
						icon: { type: ["string", "null"], maxLength: 64 },
						shell: { type: ["string", "null"], maxLength: 512 },
						args: {
							type: "array",
							items: { type: "string" },
							maxItems: 64,
						},
						cwd: { type: ["string", "null"], maxLength: 1024 },
						direct_process: { type: "boolean" },
					},
					minProperties: 1,
					additionalProperties: false,
				},
				params: {
					type: "object",
					required: ["id"],
					properties: {
						id: { type: "string" },
					},
				},
			},
		},
		async (request, reply) => {
			const { id } = request.params;

			if (!isValidUlid(id)) {
				return reply.code(400).send({
					error: { code: "VALIDATION_ERROR", message: "Invalid channel ID" },
				});
			}

			const { title, group_id, icon, shell, args, cwd, direct_process } = request.body;

			// Whitespace-only titles still need a manual check (schema can't validate trimmed length).
			if (title !== undefined && title !== null && title.trim().length === 0) {
				return reply.code(400).send({
					error: {
						code: "VALIDATION_ERROR",
						message: "title must be a string of 1\u2013128 characters, or null",
					},
				});
			}

			if (group_id !== undefined && group_id !== null && !isValidUlid(group_id)) {
				return reply.code(400).send({
					error: {
						code: "VALIDATION_ERROR",
						message: "group_id must be a valid ULID or null",
					},
				});
			}

			const channel = metaDal.getChannel(id);
			if (!channel) {
				return reply.code(404).send({
					error: { code: "NOT_FOUND", message: "Channel not found" },
				});
			}

			if (title !== undefined) {
				metaDal.updateChannelTitle(id, title?.trim() ?? null);
				// Recompute displayTitle and broadcast to active UI clients
				sessionManager.notifyChannelRenamed(id);
			}
			if (group_id !== undefined) {
				metaDal.updateChannelGroupId(id, group_id);
			}

			// Collect config fields and update in a single call
			const configUpdate: {
				icon?: string | null;
				shell?: string | null;
				args?: string[];
				cwd?: string | null;
				directProcess?: boolean;
			} = {};
			if (icon !== undefined) configUpdate.icon = icon;
			if (shell !== undefined) configUpdate.shell = shell;
			if (args !== undefined) configUpdate.args = args;
			if (cwd !== undefined) configUpdate.cwd = cwd;
			if (direct_process !== undefined) configUpdate.directProcess = direct_process;
			if (Object.keys(configUpdate).length > 0) {
				metaDal.updateChannelConfig(id, configUpdate);
			}

			const updated = metaDal.getChannel(id);
			return reply.code(200).send(toSnakeCase(updated && listedChannel(updated)));
		},
	);

	// POST /api/channels/:id/restart — restart a channel's PTY
	server.post<{ Params: { id: string } }>("/api/channels/:id/restart", async (request, reply) => {
		const { id } = request.params;

		if (!isValidUlid(id)) {
			return reply.code(400).send({
				error: { code: "VALIDATION_ERROR", message: "Invalid channel ID" },
			});
		}

		const channel = metaDal.getChannel(id);
		if (!channel) {
			return reply.code(404).send({
				error: { code: "NOT_FOUND", message: "Channel not found" },
			});
		}

		try {
			const ok = await sessionManager.restartChannel(id);
			if (ok === "saved-output") {
				return reply.code(409).send({
					error: {
						code: "CHANNEL_NOT_REUSABLE",
						message: "This pane shows saved output. Open a new terminal on this host.",
					},
				});
			}
			if (ok === "busy") {
				return reply.code(409).send({
					error: {
						code: "HOST_BUSY",
						message:
							"Wait for the current activity on this host to finish before restarting the terminal.",
					},
				});
			}
			if (!ok) {
				// Its host is away, refused at once or gone while it started: said
				// so, with the host and its status, for a pane to wait for it (#605).
				const away = sessionManager.hostUnreachableFor(id);
				if (away !== null) {
					return reply.code(503).send({
						error: {
							code: away.code,
							message: away.message,
							host_id: away.hostId,
							host_status: away.hostStatus,
						},
					});
				}
				return reply.code(503).send({
					error: { code: "RESTART_FAILED", message: "Unable to restart channel" },
				});
			}
			return reply.code(200).send({ channel_id: id });
		} catch (err) {
			return reply.code(500).send({
				error: {
					code: "RESTART_ERROR",
					message: err instanceof Error ? err.message : "Unknown error",
				},
			});
		}
	});

	// DELETE /api/channels/:id — destroy a channel's PTY and mark it dead
	server.delete<{ Params: { id: string } }>("/api/channels/:id", async (request, reply) => {
		const { id } = request.params;

		if (!isValidUlid(id)) {
			return reply.code(400).send({
				error: { code: "VALIDATION_ERROR", message: "Invalid channel ID" },
			});
		}

		const channel = metaDal.getChannel(id);
		if (!channel) {
			return reply.code(404).send({
				error: { code: "NOT_FOUND", message: "Channel not found" },
			});
		}

		// Already dead: purge. The row goes first, so nothing lists it or reads
		// its output any more, and the purge deletes only the output of a
		// channel meta.db no longer has. That output follows in the spool GC's
		// bounded batches, after the answer: one statement over a channel's
		// whole history froze the hub on a spool grown before #785 (#786). If
		// the hub stops first, a GC pass finds it orphaned and deletes it.
		if (channel.status === "dead") {
			// Being started again: its SPAWN_OK needs this row (#1118).
			if (sessionManager.isChannelStarting(id)) {
				return reply.code(409).send({
					error: { code: "CHANNEL_STARTING", message: "That terminal is being started again." },
				});
			}
			metaDal.deleteChannel(id);
			void sessionManager.purgeChannelOutput([id]);
			return reply.code(200).send({ ok: true, purged: true });
		}

		if (!sessionManager.destroyChannel(id)) {
			// Channel exists in DB but not in SessionManager's in-memory map
			// (e.g. orphaned after hub restart). Mark dead directly, as killed:
			// a pane that finds it ended must not bring it back (#592).
			metaDal.updateChannelStatus(id, "dead", undefined, "killed");
		}
		return reply.code(200).send({ ok: true });
	});
}
