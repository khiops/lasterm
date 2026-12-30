import type { Server as HttpServer } from "node:http";
import type { Server as HttpsServer } from "node:https";
import * as path from "node:path";
import cors from "@fastify/cors";
import fastifyHelmet from "@fastify/helmet";
import websocket from "@fastify/websocket";
import { DEFAULT_TRANSFER_CONFIG, MAX_WALLPAPER_SIZE } from "@lasterm/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import Fastify from "fastify";
import { registerAccessRoutes } from "./api/access.js";
import { registerAgentRoutes } from "./api/agents.js";
import { registerChannelRoutes } from "./api/channels.js";
import { registerConfigRoutes } from "./api/config.js";
import { registerFileArchiveRoutes } from "./api/file-archive.js";
import { registerFileContentRoutes, TICKET_ROUTES } from "./api/file-content.js";
import { registerFileRoutes } from "./api/files.js";
import { registerFontRoutes } from "./api/fonts.js";
import { registerGroupRoutes } from "./api/groups.js";
import { registerHostConnectionRoutes } from "./api/host-connection.js";
import { registerHostGroupRoutes } from "./api/host-groups.js";
import { registerHostRoutes } from "./api/hosts.js";
import { type AnnounceHostsChange, createHostsChangeAnnouncer } from "./api/hosts-changed.js";
import { registerLaunchProfileRoutes } from "./api/launch-profiles.js";
import { registerLogDownloadRoutes } from "./api/log-downloads.js";
import { registerLoggingRoutes } from "./api/logging.js";
import { registerLogRoutes } from "./api/logs.js";
import { registerPairRoutes } from "./api/pair.js";
import { registerRecordingRoutes } from "./api/recordings.js";
import { registerReleasePublicationRoute } from "./api/release-publication.js";
import { registerSessionRoutes } from "./api/sessions.js";
import { registerSshKeyRoutes } from "./api/ssh-keys.js";
import { registerThemeRoutes } from "./api/themes.js";
import { registerTokenRoutes } from "./api/tokens.js";
import { registerTransferRoutes } from "./api/transfers.js";
import { registerWallpaperRoutes } from "./api/wallpapers.js";
import { getBootAssetToken, requestHasValidAssetToken } from "./asset-token.js";
import {
	hashToken,
	judgeCredential,
	listTokens,
	PRIMARY_TOKEN_ID,
	tokensEqual,
	upsertPrimaryToken,
} from "./auth.js";
import { BUILD_HASH, HUB_VERSION } from "./build-version.js";
import { getConfigDir, getStateDir } from "./cli.js";
import type { AuthConfig } from "./config.js";
import {
	ConfigResolver,
	corsOriginsToRegexps,
	loadAuthConfig,
	loadCorsOrigins,
	loadGcConfig,
	matchCorsOrigin,
} from "./config.js";
import { DownloadTickets } from "./files/download-tickets.js";
import { HostFilesService } from "./files/host-files-service.js";
import { startFolderSettings } from "./files/start-folder.js";
import { LOCAL_MACHINE } from "./logging/detail-recorder.js";
import { programName, programs, word } from "./logging/detail-values.js";
import type { HubLogger } from "./logging/hub-logger.js";
import type { LoggerRegistry } from "./logging/index.js";
import {
	HubLogController,
	type ServerLogOptions,
	serverLoggerOptions,
} from "./logging/request-log.js";
import { SecurityLog } from "./logging/security-log.js";
import { isRemoteRequest, RemoteAccess } from "./remote-access.js";
import { createRestBearerCheck } from "./rest-bearer.js";
import { registerSeaStaticServing } from "./sea-static-server.js";
import { SessionManager } from "./session/session-manager.js";
import { seedShellProfiles } from "./shell-discovery.js";
import type { QuitResult } from "./shutdown.js";
import { listenFromPort } from "./start-port.js";
import type { DatabaseManager } from "./storage/db.js";
import { MetaDAL } from "./storage/meta.js";
import { TransfersDAL } from "./storage/transfers-dal.js";
import { ThemeManager } from "./theme-manager.js";
import { TransferService } from "./transfers/transfer-service.js";
import { registerWebUiDirectory } from "./web-ui-files.js";
import { registerWsRoutes, WS_MAX_MESSAGE_BYTES, type WsRoutes } from "./ws/ws-handler.js";

declare module "fastify" {
	interface FastifyInstance {
		/**
		 * The security events of SECURITY.md § 7.1. Decorated by createServer, so
		 * every route and hook records through the same log without being handed it.
		 */
		security: SecurityLog;
	}
}

/**
 * Mutable set of exact CORS origins allowed by the server.
 * Pre-populated with Tauri origins and user-configured origins at server creation.
 * Exact localhost origins (e.g. http://localhost:4100) are added after the server
 * starts and the actual port is known — call addStartupCorsOrigins() after listen.
 */
const _corsAllowedOrigins = new Set<string>();
const PROTECTED_PUBLIC_ASSET_PREFIXES = [
	"/public/fonts",
	"/public/system-fonts",
	"/public/sounds",
	"/public/wallpapers",
];

function isProtectedPublicAssetPath(pathname: string): boolean {
	return PROTECTED_PUBLIC_ASSET_PREFIXES.some(
		(prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
	);
}

/**
 * The two paths a request is judged on. `routePath` is the pattern of the route
 * the router matched, the handler that will run (`/api/hosts` for a request
 * spelled `/%61pi/hosts`: find-my-way decodes the path before matching, and
 * the WHATWG pathname keeps the escape), or the pathname when no route
 * matched. `pathname` is the WHATWG pathname, which still decides for a
 * request a catch-all took (`/*` under the embedded web UI).
 */
function requestPaths(request: FastifyRequest): { routePath: string; pathname: string } {
	const pathname = new URL(request.url, "http://localhost").pathname;
	return { routePath: request.routeOptions.url ?? pathname, pathname };
}

/**
 * Add one or more exact origin strings to the CORS allowlist.
 * Safe to call multiple times; duplicates are ignored.
 * Call this after startServer() returns the actual port to add exact localhost origins.
 */
export function addCorsOrigins(...origins: string[]): void {
	for (const o of origins) {
		_corsAllowedOrigins.add(o);
	}
}

/**
 * Add startup-only loopback origins once the server has bound.
 *
 * Returns the actual port from the listen address, which may differ from the
 * requested port when zero_conf moved past a taken or reserved one.
 */
export function addStartupCorsOrigins(address: string, requestedPort?: number): number {
	const port = new URL(address).port;
	const actualPort = port ? Number(port) : (requestedPort ?? 0);

	// SEC-020: Inject exact localhost origins now that the actual port is known.
	// These replace the former wildcard http://localhost:* and http://127.0.0.1:* patterns.
	addCorsOrigins(`https://localhost:${actualPort}`, `https://127.0.0.1:${actualPort}`);
	// In non-production environments also allow the Vite dev server origin.
	if (process.env.NODE_ENV !== "production") {
		addCorsOrigins("http://localhost:5173");
	}

	return actualPort;
}

interface ServerBaseOptions {
	host?: string; // default: "127.0.0.1"
	port?: number; // absent: let the operating system assign an unused port
	/**
	 * Fastify's own log. Default `true`: standard output from INFO, which the
	 * desktop keeps as `hub.log`. A spec passes a level and a destination to read
	 * back what a hub run writes there.
	 */
	logger?: boolean | ServerLogOptions;
	dbManager?: DatabaseManager; // when provided, WS routes are registered
	authToken?: string; // when provided, Bearer auth is enforced on all routes except /api/health
	/**
	 * This hub's key, sent to every agent daemon in its AUTH so the daemon can
	 * give this hub its own channels (#127). startHub always passes it; a server
	 * built without one, as tests do, sends an empty key, which every daemon
	 * refuses. Never logged.
	 */
	hubKey?: string;
	ownerToken?: string; // shutdown-only owner token from runtime.json
	onShutdown?: () => Promise<void> | void; // called after POST /api/shutdown has replied
	/** Called by owner-token POST /api/quit while its response remains open. */
	authConfig?: AuthConfig; // override auth config (bypasses config.toml, useful for tests)
	configDir?: string; // override config directory (defaults to getConfigDir())
	corsOrigins?: string[]; // override CORS allowlist (bypasses config.toml, useful for tests)
	skipShellDiscovery?: boolean; // disable auto-shell-seeding (useful for tests)
	hubLogger?: HubLogger; // global hub log sink
	/**
	 * Where security events are recorded. startHub always passes one writing to
	 * `logs/hub.jsonl`; a server built without one records them through Fastify's
	 * own logger instead, so no way of constructing a server drops them.
	 */
	securityLog?: SecurityLog;
	loggerRegistry?: LoggerRegistry; // per-channel log registry
	logsDir?: string; // base logs directory (e.g. ~/.local/state/lasterm/logs)
}

/** The response and teardown halves of quit are one capability, never independent hooks. */
type ServerQuitOptions =
	| (ServerBaseOptions & {
			ownerToken: string;
			onQuit: (sessionManager: SessionManager | null) => Promise<QuitResult>;
			onQuitDelivered: () => Promise<void> | void;
	  })
	| (Omit<ServerBaseOptions, "ownerToken"> & {
			ownerToken?: never;
			onQuit?: never;
			onQuitDelivered?: never;
	  });

/** Certificate and key are intentionally impossible to omit or supply independently. */
type ServerTlsOptions = { tls: { cert: string; key: string } };

export type ServerOptions = ServerQuitOptions & ServerTlsOptions;

/** The only options consumed after a server has already been created. */
export interface StartServerOptions {
	host?: string;
	port?: number;
}

export async function createServer(options: ServerOptions): Promise<FastifyInstance> {
	// Fastify's per-request lines, held to the levels CLAUDE.md allows (#512).
	const logController = new HubLogController();
	const server = Fastify<HttpsServer>({
		logger: serverLoggerOptions(options.logger ?? true),
		logController,
		https: options.tls,
	}) as unknown as FastifyInstance;
	server.decorate(
		"security",
		options.securityLog ?? new SecurityLog((msg, fields) => server.log.info(fields, msg)),
	);
	server.decorateRequest("authTokenId", null);
	server.decorateRequest("downloadGrant", null);
	server.decorateRequest("credentialAccepted", false);
	withholdUnexpectedFailures(server, logController);
	// Download tickets (#840), and how a ticket's route names its host, set
	// once the host files are built below.
	const downloadTickets = new DownloadTickets();
	let ticketHostOf:
		| ((param: "id" | "hostId" | "machineId", value: string) => string | null)
		| null = null;
	// The second listener (#96), made below: a server built without databases, or without auth, has none.
	let remoteAccess: RemoteAccess | null = null;
	endWhatOutlastsTheClose(server, () => remoteAccess?.destroyConnections());

	// Helmet — sets security-related HTTP response headers
	await server.register(fastifyHelmet, {
		contentSecurityPolicy: {
			directives: {
				defaultSrc: ["'self'"],
				scriptSrc: ["'self'"],
				styleSrc: ["'self'", "'unsafe-inline'"],
				// 'self' covers the same-origin WebSocket; ws: and wss: would allow any host (#210).
				connectSrc: ["'self'"],
				imgSrc: ["'self'", "data:", "blob:"],
				fontSrc: ["'self'", "data:"],
				workerSrc: ["'self'", "blob:"],
			},
		},
		crossOriginEmbedderPolicy: false,
		// Ignored by browsers on 127.0.0.1; under a proxy's name, it would force HTTPS on every other
		// port of that name for a year (#96).
		strictTransportSecurity: false,
	});

	// A served asset opens to the asset token, which a browser page puts in the
	// URL because it has no other way to sign an <img> or @font-face request, or
	// to the bearer, which the desktop relays in a header (#194). The bearer is
	// checked by the auth hook below, the same check as every /api route.
	server.addHook("onRequest", async (request: FastifyRequest, reply: FastifyReply) => {
		// Gated if either path is under a protected prefix: the route that runs, and
		// the pathname a catch-all would answer.
		const { routePath, pathname } = requestPaths(request);
		if (!isProtectedPublicAssetPath(routePath) && !isProtectedPublicAssetPath(pathname)) return;
		if (requestHasValidAssetToken(request)) {
			request.credentialAccepted = true;
			return;
		}
		if (options?.authToken && request.headers.authorization !== undefined) return;

		return reply.code(403).send({
			error: {
				code: "ASSET_TOKEN_REQUIRED",
				message: "Valid asset token required",
			},
		});
	});

	// CORS — required for Tauri desktop (webview origin differs from hub)
	// and for remote hub access from web clients on other domains.
	// Origins are validated against:
	//   1. _corsAllowedOrigins — exact strings (Tauri + localhost:actualPort injected after listen)
	//   2. compiledCorsRegexps — regexp patterns from user config.toml [server] cors_origins
	//   3. the remote access's address, while it is open (#96)
	// SEC-020: No wildcard localhost origins in defaults. Exact port origins are injected
	//          by addStartupCorsOrigins() after startServer() returns the actual port.
	const configDir = options?.configDir ?? getConfigDir();
	// SEC-027: load auth config once and reuse across all call sites
	const authConfig =
		options?.authConfig !== undefined ? options.authConfig : loadAuthConfig(configDir);

	// Determine origin patterns for this server instance.
	// When corsOrigins is overridden (tests), use that list exclusively.
	// Otherwise, load from config.toml — user patterns may include wildcards.
	const corsPatterns =
		options?.corsOrigins !== undefined ? options.corsOrigins : loadCorsOrigins(configDir);

	// Repopulate the module-level Set. Hub is a singleton — one server per process.
	_corsAllowedOrigins.clear();
	// Wildcard patterns go to regex matching; exact strings go into the Set for O(1) lookup.
	const wildcardPatterns: string[] = [];
	for (const o of corsPatterns) {
		if (o.includes("*")) {
			wildcardPatterns.push(o);
		} else {
			_corsAllowedOrigins.add(o);
		}
	}
	const compiledCorsRegexps = corsOriginsToRegexps(wildcardPatterns);
	const isCorsOriginAllowed = (origin: string): boolean =>
		_corsAllowedOrigins.has(origin) ||
		matchCorsOrigin(origin, compiledCorsRegexps) ||
		remoteAccess?.acceptsOrigin(origin) === true;

	await server.register(cors, {
		origin: (origin, cb) => {
			// No origin header (same-origin or non-browser): deny CORS headers
			if (!origin) return cb(null, false);
			// Exact match first (O(1)), then wildcard regexp matching.
			cb(null, isCorsOriginAllowed(origin));
		},
		methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
		// What a web client on another allowed origin reads of a download (#840),
		// and where a recording's export goes on (#80).
		exposedHeaders: [
			"ETag",
			"Content-Range",
			"Content-Length",
			"Content-Disposition",
			"X-Lasterm-Cast-Last-Seq",
			"X-Lasterm-Cast-Next-Seq",
			"X-Lasterm-Cast-Lost",
		],
		allowedHeaders: [
			"Content-Type",
			"Authorization",
			"X-Lasterm-Owner",
			"X-Lasterm-Client",
			// A download's resume and its record (#840).
			"Range",
			"If-Range",
			"X-Lasterm-Download",
			"X-Lasterm-Client-Id",
		],
		credentials: true,
	});

	// Ending the hub and changing the remote access stay with this computer (#96): refused through
	// the remote access before any credential is looked at, and by the route that would run, however
	// its path is written.
	server.addHook("onRequest", async (request: FastifyRequest, reply: FastifyReply) => {
		if (!isRemoteRequest(request)) return;
		const route = `${request.method} ${request.routeOptions.url}`;
		if (!PRIVATE_ROUTES.includes(route)) return;
		return reply.code(403).send({
			error: "NOT_ALLOWED_REMOTELY",
			message: "Only accepted on the computer where the hub runs",
		});
	});

	server.addHook("onRequest", async (request: FastifyRequest, reply: FastifyReply) => {
		const pathname = new URL(request.url, "http://localhost").pathname;
		if (request.method !== "POST" || (pathname !== "/api/shutdown" && pathname !== "/api/quit"))
			return;

		if (!hasValidShutdownOwnerToken(request, options?.ownerToken)) {
			return sendOwnerTokenRequired(reply);
		}

		if (!isLoopbackAddress(request.ip)) {
			return sendLoopbackRequired(reply);
		}
	});

	// Auth enforcement — applied before route matching
	if (options?.authToken) {
		const primaryToken = options.authToken;
		const db = options.dbManager?.meta ?? null;
		const resolvedAuthConfig = authConfig;
		const ttlDays = resolvedAuthConfig.tokenTtlDays;

		// When a DB is available, seed the primary token record so all validation
		// goes through the DB path (expiry + revocation checks).
		if (db) {
			// The recorded primary token differs from auth.json's only when that file
			// was replaced between two runs: the manual rotation of SECURITY.md § 2.1,
			// or a substitution nobody asked for, which is the case worth a record.
			const previous = listTokens(db).find((record) => record.id === PRIMARY_TOKEN_ID);
			upsertPrimaryToken(db, primaryToken);
			if (previous && previous.tokenHash !== hashToken(primaryToken)) {
				server.security.tokenRotated({ tokenId: PRIMARY_TOKEN_ID });
			}
		}

		const checkBearer = createRestBearerCheck({
			store: db,
			primaryToken,
			ttlDays,
			log: server.log,
			security: server.security,
		});

		const ticketInvalid = (reply: FastifyReply): FastifyReply =>
			reply
				.code(401)
				.send({ error: "TICKET_INVALID", message: "The download ticket is not valid" });

		server.addHook("onRequest", async (request: FastifyRequest, reply: FastifyReply) => {
			// CORS preflight is handled by @fastify/cors — skip auth.
			if (request.method === "OPTIONS") return;

			// Exemptions follow the route that will run, never a pathname that only
			// looks like one: `/api/x/../health` reads /api/health but runs another
			// route. Protection follows either path.
			const { routePath, pathname } = requestPaths(request);

			// Unauthenticated endpoints — exact route match
			if (routePath === "/api/health") return;
			if (routePath === "/api/pair/verify") return;
			if (request.method === "POST" && (routePath === "/api/shutdown" || routePath === "/api/quit"))
				return;

			// A browser's ordinary download carries no header: a GET on exactly a
			// download route, with no bearer, passes on a ticket made for that
			// route's kind and host (#840). Any other request carrying a ticket is
			// judged by its bearer below, which never consumes a ticket, but on the
			// archive route, where nothing but a ticket passes.
			const ticketRoute = TICKET_ROUTES[routePath];
			const ticket = (request.query as { ticket?: unknown } | null)?.ticket;
			if (
				ticketRoute !== undefined &&
				request.method === "GET" &&
				request.headers.authorization === undefined &&
				typeof ticket === "string"
			) {
				const params = request.params as Record<string, string | undefined>;
				const value = params[ticketRoute.param] ?? "";
				const expected = routePath.replace(`:${ticketRoute.param}`, encodeURIComponent(value));
				const hostId =
					pathname === expected ? (ticketHostOf?.(ticketRoute.param, value) ?? null) : null;
				const grant =
					hostId === null ? null : downloadTickets.take(ticket, ticketRoute.kind, hostId);
				if (grant !== null) {
					// Whatever answers this request, a refusal included.
					reply.raw.once("close", grant.release);
					// A ticket is worth what its token is worth now.
					const verdict =
						typeof grant.tokenHash === "string"
							? judgeCredential(
									{ tokenHash: grant.tokenHash },
									{
										store: db,
										primaryToken,
										primaryWithoutStore: "accept",
										remote: isRemoteRequest(request),
										log: server.log,
									},
								)
							: null;
					if (verdict?.status === "unavailable") {
						return reply.code(503).send({
							error: "AUTH_UNAVAILABLE",
							message: "The hub cannot check credentials right now",
						});
					}
					if (verdict?.status !== "invalid") {
						request.downloadGrant = grant;
						request.credentialAccepted = true;
						return;
					}
				}
				return ticketInvalid(reply);
			}
			if (ticketRoute?.kind === "archive" && request.method === "GET") return ticketInvalid(reply);

			// WebSocket auth is handled at the message level (AUTH → AUTH_OK/AUTH_FAIL),
			// not at the HTTP upgrade level.
			if (routePath === "/ws" || routePath.startsWith("/ws/")) return;

			// Static assets (index.html, JS bundles, etc.) do not require auth —
			// the UI itself handles the pairing/auth flow on first load. A served
			// asset the asset gate passed on without its token carries a bearer,
			// which is checked here like any /api request (#194). Both judge the
			// route that runs as well as the path.
			const bearerAsset =
				(isProtectedPublicAssetPath(routePath) || isProtectedPublicAssetPath(pathname)) &&
				!requestHasValidAssetToken(request);
			if (!routePath.startsWith("/api/") && !pathname.startsWith("/api/") && !bearerAsset) return;

			const outcome = checkBearer(request);
			if (!outcome.ok) {
				return reply.code(outcome.status).send({ error: outcome.code, message: outcome.message });
			}
		});
	}

	// Health endpoint — unauthenticated, always available for debugging
	server.get("/api/health", async (request) => {
		return {
			status: "ok",
			version: HUB_VERSION,
			build: BUILD_HASH,
			// A device that comes this way may be trusted, for that long without use; 0 is no end (#96).
			...(isRemoteRequest(request) && { trust_days: authConfig.tokenTtlDays }),
		};
	});
	registerReleasePublicationRoute(server);

	server.get("/api/assets/token", async () => {
		const token = getBootAssetToken();
		return { assetToken: token, token };
	});

	const fastifyMultipart = (await import("@fastify/multipart")).default;
	await server.register(fastifyMultipart, { limits: { fileSize: MAX_WALLPAPER_SIZE } });

	const agentRouteDeps = {
		authToken: options?.authToken ?? null,
		db: options?.dbManager?.meta ?? null,
		tokenTtlDays: authConfig.tokenTtlDays,
		isOriginAllowed: isCorsOriginAllowed,
	};
	if (!options?.dbManager) {
		registerAgentRoutes(server, agentRouteDeps);
	}

	// Register WebSocket support and routes when a dbManager is provided
	let sessionManager: SessionManager | null = null;
	if (options?.dbManager) {
		await server.register(websocket, { options: { maxPayload: WS_MAX_MESSAGE_BYTES } });

		// Load config from config.toml before creating SessionManager
		const gcConfig = loadGcConfig(configDir);

		// Build configResolver before SessionManager so it can be injected for title resolution
		const metaDalForConfig = new MetaDAL(options.dbManager.meta);
		const configResolver = new ConfigResolver(metaDalForConfig);
		configResolver.loadFromFile(configDir);

		// Build a shared LoggerRegistry if not provided (shared across SessionManager + agents)
		const loggerRegistry: LoggerRegistry = options.loggerRegistry ?? new Map();

		const logsDir = options.logsDir ?? path.join(getStateDir(), "logs");
		sessionManager = new SessionManager(
			options.dbManager,
			gcConfig,
			configResolver.agentConfig,
			configResolver,
			options.hubLogger,
			loggerRegistry,
			logsDir,
			server.security,
		);
		const activeSessionManager = sessionManager;
		if (options?.authToken) {
			activeSessionManager.setPrimaryToken(options.authToken);
		}
		if (options?.hubKey) {
			activeSessionManager.setHubKey(options.hubKey);
		}
		const metaDal = new MetaDAL(options.dbManager.meta);
		let profileNoticeQueued = false;
		const announceProfiles = (): void => {
			if (profileNoticeQueued) return;
			profileNoticeQueued = true;
			queueMicrotask(() => {
				profileNoticeQueued = false;
				activeSessionManager.broadcastToAllClients({ type: "LAUNCH_PROFILES_CHANGED" });
			});
		};
		metaDal.launchProfiles.onChanged(announceProfiles);
		activeSessionManager.onLaunchProfilesChanged(announceProfiles);

		// First-run: ensure the built-in local host exists. It is known by its
		// type: the user may have renamed it (#658).
		const wasNew = metaDal.listLocalHosts().length === 0;
		await activeSessionManager.ensureLocalHost();
		if (wasNew) {
			server.log.info("Created default local host");
		}

		// First-run: auto-detect and seed launch profiles from available shells.
		// Runs async after startup so it never blocks the server from accepting connections.
		// seedShellProfiles is idempotent — safe to call on every startup.
		// Skipped when skipShellDiscovery is set (e.g. in tests).
		if (!options?.skipShellDiscovery) {
			void seedShellProfiles(metaDal)
				.then((result) => {
					if (result.profilesCreated > 0) {
						server.log.info(
							{
								profilesCreated: result.profilesCreated,
								shells: result.profiles.map((p) => programName(p.shell)),
							},
							"auto-detected and created launch profiles for available shells",
						);
						activeSessionManager.logDetail?.note(null, "info", word("launch profiles created"), {
							shells: programs(result.profiles.map((p) => p.shell)),
						});
					}
				})
				// The probes now outlast the moment they were started in: a hub
				// stopped meanwhile has closed the database they write to.
				.catch((err: unknown) => {
					server.log.warn({ err }, "shell discovery did not complete");
					activeSessionManager.logDetail?.note(
						null,
						"warn",
						word("shell discovery did not complete"),
					);
				});
		}

		await activeSessionManager.startup();

		registerAgentRoutes(server, {
			...agentRouteDeps,
			broadcastAgentFetchMessage: (message) => {
				activeSessionManager.broadcastToAllClients(message);
			},
		});

		// The files of a terminal's host (#832), and the uploads to it (#833),
		// which follow the windows and the write locks the WebSocket route holds.
		const hostFiles = new HostFilesService({
			channelHost: (channelId) => metaDal.getChannelWithHost(channelId),
			hostOs: (hostId) => metaDal.getHost(hostId)?.os ?? null,
			sshHost: (hostId) => activeSessionManager.connectedSshAgent(hostId),
			// Listings and stats ask the host's agent first (#1201).
			agent: (hostId) => activeSessionManager.connectedAgent(hostId),
			// The folder a panel opens at when the terminal's own is unknown (#836).
			startFolder: (channelId) => startFolderSettings(channelId, metaDal, configResolver),
			hostType: (hostId) => metaDal.getHost(hostId)?.type ?? null,
		});
		ticketHostOf = (param, value) => {
			if (param === "machineId") {
				if (value === LOCAL_MACHINE) return value;
				try {
					return metaDal.getHost(value)?.type === "ssh" ? value : null;
				} catch {
					// The store cannot say: the ticket's token is judged, then the route looks again.
					return value;
				}
			}
			try {
				return hostFiles.hostOf(param === "id" ? { channelId: value } : { hostId: value }).hostId;
			} catch {
				return null;
			}
		};
		let routesForTransfers: WsRoutes | null = null;
		const metaDb = options.dbManager.meta;
		const transfers = new TransferService({
			files: hostFiles,
			mayWrite: (channelId, clientId) => routesForTransfers?.mayWrite(channelId, clientId) ?? false,
			// A token, or null without authentication; undefined for a window that left.
			isOpen: (clientId) =>
				routesForTransfers !== null && routesForTransfers.clientToken(clientId) !== undefined,
			channelEnded: (channelId) => {
				const channel = metaDal.getChannel(channelId);
				return channel === undefined || channel.status === "dead";
			},
			clientsOf: (channelId) =>
				activeSessionManager.getClientsForChannel(channelId).map((client) => client.id),
			send: (clientId, message) =>
				routesForTransfers?.sendTo(clientId, message as Parameters<WsRoutes["sendTo"]>[1]),
			isConnected: (hostId, hostType) =>
				hostType === "local" || activeSessionManager.connectedSshAgent(hostId) !== null,
			connect: (hostId, clientId) => activeSessionManager.connectForTransfer(hostId, clientId),
			verifyFor: (hostId, channelId) =>
				configResolver.resolve(hostId, channelId).transferVerify !== false,
			maxConcurrent: () =>
				configResolver.uiConfig.transfer.maxConcurrent ?? DEFAULT_TRANSFER_CONFIG.maxConcurrent,
			onHostIdle: (hostId) => activeSessionManager.transfersEnded(hostId),
			// Kept in meta.db, so that a restart, a crash or an update loses none (#860).
			store: new TransfersDAL(options.dbManager.meta),
			hostType: (hostId) => metaDal.getHost(hostId)?.type ?? null,
			// Where another device's upload can be resumed from, as its credential is named (#837).
			deviceLabel: (tokenId) =>
				listTokens(metaDb).find((token) => token.id === tokenId)?.label ?? null,
		});
		activeSessionManager.setTransfers(transfers);
		// What a hub before this one left: interrupted, until a window resumes it.
		transfers.restore();
		server.addHook("onClose", async () => {
			transfers.shutdown();
		});

		const wsRoutes = await registerWsRoutes(
			server,
			activeSessionManager,
			options.authToken,
			options.authToken ? (options.dbManager.meta ?? null) : null,
			options.authToken ? authConfig.tokenTtlDays : undefined,
			{
				transfers: {
					service: transfers,
					clientGone: (clientId) => transfers.clientGone(clientId),
					lockChanged: (channelId) => transfers.lockChanged(channelId),
				},
			},
		);
		routesForTransfers = wsRoutes;
		// Every client hears that the hosts or their groups changed, once for a
		// burst of writes (#783).
		const hostsChange = createHostsChangeAnnouncer((message) => {
			activeSessionManager.broadcastToAllClients(message);
		});
		server.addHook("onClose", async () => {
			hostsChange.cancel();
		});
		// And what the hub records of a host on its own, in the same bursts
		// (#789). Not the local host created above: no client is connected yet,
		// and each reads the hosts once it is.
		activeSessionManager.onHostChanged(() => hostsChange.announce("hosts"));
		// Every route that writes a host says so at once, which is when a machine
		// appears in detailed logging, or goes with its state (#1339).
		const announceHosts: AnnounceHostsChange = (scope) => {
			activeSessionManager.logDetail?.hostsChanged();
			hostsChange.announce(scope);
		};
		registerHostRoutes(server, metaDal, activeSessionManager, announceHosts);
		registerHostGroupRoutes(server, metaDal, hostsChange.announce);
		registerLaunchProfileRoutes(server, metaDal);
		registerSessionRoutes(server, metaDal, activeSessionManager);
		registerHostConnectionRoutes(
			server,
			metaDal,
			activeSessionManager,
			hostsChange.announce,
			wsRoutes.clientToken,
		);
		registerChannelRoutes(server, metaDal, activeSessionManager);
		registerRecordingRoutes(server, activeSessionManager);
		registerFileRoutes(server, { files: hostFiles, writerCheck: wsRoutes.writerCheck });
		registerFileContentRoutes(server, {
			files: hostFiles,
			tickets: downloadTickets,
			responseOpen: (hostId, download) => activeSessionManager.downloadOpened(hostId, download),
			responseOpening: (hostId) => activeSessionManager.downloadOpening(hostId),
		});
		registerFileArchiveRoutes(server, {
			files: hostFiles,
			tickets: downloadTickets,
			responseOpen: (hostId) => activeSessionManager.downloadOpened(hostId),
			responseOpening: (hostId) => activeSessionManager.downloadOpening(hostId),
		});
		registerTransferRoutes(server, {
			transfers,
			clientToken: (clientId) => wsRoutes.clientToken(clientId),
		});
		registerGroupRoutes(server, metaDal);
		registerConfigRoutes(
			server,
			metaDal,
			configResolver,
			activeSessionManager,
			hostsChange.announce,
		);
		registerFontRoutes(server, configDir);
		registerWallpaperRoutes(server, configDir);
		registerSshKeyRoutes(server);
		const themeManager = new ThemeManager(configDir);
		await themeManager.init();
		registerThemeRoutes(server, themeManager, (message) => {
			activeSessionManager.broadcastToAllClients(message);
		});
		if (options.authToken) {
			const access = new RemoteAccess({
				application: server.server as unknown as HttpServer,
				configDir,
				log: server.log,
			});
			remoteAccess = access;
			// Once the private listener has its port, so that it has it first. The start waits for no more:
			// whoever asks for the state of the access gets it once it is known.
			server.addHook("onListen", () => access.start());
			// After the WebSocket plugin's own hook, which has asked its clients to leave.
			server.addHook("preClose", () => access.stop());
			registerAccessRoutes(server, { access, config: configResolver, configDir });
			registerPairRoutes(server, {
				authConfig: authConfig,
				db: options.dbManager.meta,
				metaDal,
			});
			registerTokenRoutes(server, {
				db: options.dbManager.meta,
				sockets: wsRoutes,
			});
		}
		await registerUserFonts(server, configDir);
		await registerUserSounds(server, configDir);
		await registerUserWallpapers(server, configDir);
		await registerLogRoutes(server, logsDir);
		registerLogDownloadRoutes(server, {
			logsDir,
			tickets: downloadTickets,
			host: (id) => metaDal.getHost(id) ?? null,
			sshAgent: (hostId) => activeSessionManager.connectedSshAgent(hostId),
			agentSha256: (hostId) => metaDal.getHostAgentSha256(hostId),
			responseOpen: (hostId) => activeSessionManager.downloadOpened(hostId),
		});
		if (activeSessionManager.logDetail !== null) {
			registerLoggingRoutes(server, activeSessionManager.logDetail);
		}
		server.addHook("onClose", async () => {
			await activeSessionManager.shutdown();
		});
	}

	server.post("/api/shutdown", (request, reply) => {
		if (!hasValidShutdownOwnerToken(request, options?.ownerToken)) {
			sendOwnerTokenRequired(reply);
			return;
		}
		if (!isLoopbackAddress(request.ip)) {
			sendLoopbackRequired(reply);
			return;
		}
		request.credentialAccepted = true;

		const url = new URL(request.url, "http://localhost");
		const force = url.searchParams.get("force") === "1";
		const callerClientId = getHeaderValue(
			request.headers["x-lasterm-client-id"] ?? request.headers["x-lasterm-client"],
		);
		const others = sessionManager?.getOthersCount(callerClientId) ?? 0;

		if (others > 0 && !force) {
			reply.code(409).send({ others });
			return;
		}

		reply.code(200).send({ ok: true });
		setImmediate(() => {
			Promise.resolve(options?.onShutdown?.()).catch((err) => {
				server.log.error({ err }, "shutdown request failed after response");
			});
		});
	});

	server.post("/api/quit", async (request, reply) => {
		if (!hasValidShutdownOwnerToken(request, options?.ownerToken)) {
			sendOwnerTokenRequired(reply);
			return;
		}
		if (!isLoopbackAddress(request.ip)) {
			sendLoopbackRequired(reply);
			return;
		}
		request.credentialAccepted = true;
		if (!options?.onQuit) return sendQuitUnavailable(reply);

		const url = new URL(request.url, "http://localhost");
		const force = url.searchParams.get("force") === "1";
		const callerClientId = getHeaderValue(
			request.headers["x-lasterm-client-id"] ?? request.headers["x-lasterm-client"],
		);
		// The guard is about STARTING a quit. Once one has begun, the terminals this
		// would have protected are already ending, and refusing would tell a caller
		// the quit was declined while the hub is in fact dying. An in-flight quit is
		// joined instead, which is what it did before this guard existed.
		const alreadyQuitting = sessionManager?.isQuitting() ?? false;
		const others = alreadyQuitting ? 0 : (sessionManager?.getOthersCount(callerClientId) ?? 0);
		if (others > 0 && !force) {
			return reply.code(409).send({
				others,
				message: `Quit would end terminals for ${others} other connected client(s); this count is a snapshot.`,
			});
		}

		const result = await options.onQuit(sessionManager);
		// Nothing was begun, so there is no teardown to hand over.
		if (result.unavailable) return sendQuitUnavailable(reply);
		reply.code(result.ok ? 200 : 503).send({
			ok: result.ok,
			// "Local agent stopped", or "No local agent was running" (#871).
			message: result.ok ? `${result.message}; hub is shutting down` : result.message,
			// This records the request-scoped override, not proof of a human confirmation or an audit.
			...(force ? { override: true } : {}),
			...(result.stdout ? { stdout: result.stdout } : {}),
			...(result.stderr ? { stderr: result.stderr } : {}),
		});
		// Keep the request alive through the stopper, then allow Fastify to flush it
		// before the same coordinator tears the hub down.
		setImmediate(() => {
			Promise.resolve(options.onQuitDelivered?.()).catch((err) => {
				server.log.error({ err }, "quit request failed after response");
			});
		});
	});

	// Serve the embedded web client.
	// Priority: disk static/ directory → SEA embedded manifest → dev mode (no serving).
	await registerStaticIfExists(server);
	// When running as a SEA binary there is no static/ on disk — fall back to
	// the in-memory manifest embedded in the SEA blob.
	await registerSeaStaticServing(server);

	return server;
}

/**
 * How long a closing server lets what it serves finish by itself: an answer
 * being written, a chunk the host is acknowledging, a WebSocket answering the
 * close (#872).
 */
export const CLOSE_DRAIN_MS = 1_000;

/**
 * A close waits for every connection to end, and nothing ends one that is
 * still busy: Fastify closes only the idle ones, and a WebSocket client gets
 * the `ws` library's 30 s to answer the close. An upload's chunk whose body
 * stops arriving, as a desktop's does while it quits, or a window's socket
 * whose client reads nothing, held a quitting hub past its teardown bound, so
 * that it exited 1 (#872). Past `CLOSE_DRAIN_MS`, what remains is ended: the
 * HTTP connections destroyed, those of the remote access too (#96), the
 * WebSockets terminated. Each window's uploads
 * are then interrupted where the host's bytes end, as when a window leaves,
 * and the `onClose` hooks that follow save them.
 */
function endWhatOutlastsTheClose(server: FastifyInstance, destroyRemote: () => void): void {
	let drain: NodeJS.Timeout | null = null;
	server.addHook("preClose", (done) => {
		drain = setTimeout(() => {
			drain = null;
			server.server.closeAllConnections();
			destroyRemote();
			// Absent on a server built without databases: it has no WebSocket route.
			const sockets = (server as { websocketServer?: FastifyInstance["websocketServer"] })
				.websocketServer;
			for (const client of sockets?.clients ?? []) client.terminate();
		}, CLOSE_DRAIN_MS);
		drain.unref();
		done();
	});
	server.addHook("onClose", (_instance, done) => {
		if (drain !== null) clearTimeout(drain);
		drain = null;
		done();
	});
}

/**
 * A failure the code did not foresee names what failed: a path, a table. Whoever no check accepted
 * is told only that there was one (#96). Everyone else gets Fastify's own answer, as does a request
 * refused with a 4xx, and the log has the same line either way.
 */
function withholdUnexpectedFailures(
	server: FastifyInstance,
	logController: HubLogController,
): void {
	server.setErrorHandler(
		(error: Error & { statusCode?: number; status?: number }, request, reply) => {
			const status =
				reply.statusCode === 200 ? (error.statusCode ?? error.status ?? 500) : reply.statusCode;
			// Sent again, it reaches Fastify's own handler.
			if (request.credentialAccepted || (status >= 400 && status < 500)) return reply.send(error);
			reply.code(500);
			logController.defaultErrorLog(error, request, reply);
			return reply.send({
				error: "INTERNAL_ERROR",
				message: "The hub could not complete this request.",
			});
		},
	);
}

/** What the remote access never does, whatever the credential (#96). */
const PRIVATE_ROUTES: readonly string[] = [
	"POST /api/shutdown",
	"POST /api/quit",
	"PUT /api/access",
];

function getHeaderValue(value: string | string[] | undefined): string | undefined {
	return Array.isArray(value) ? value[0] : value;
}

function hasValidShutdownOwnerToken(
	request: FastifyRequest,
	ownerToken: string | undefined,
): boolean {
	const candidate = getHeaderValue(request.headers["x-lasterm-owner"]);
	if (ownerToken === undefined || candidate === undefined) return false;
	return tokensEqual(candidate, ownerToken);
}

function sendOwnerTokenRequired(reply: FastifyReply): FastifyReply {
	return reply.code(401).send({
		error: "OWNER_TOKEN_REQUIRED",
		message: "Valid X-Lasterm-Owner header required",
	});
}

/**
 * A hub with no quit to run: no quit lifecycle, or no sessions and so no agent
 * to stop. It answers 501, not 503. A 503 is the stopper's own failure, after
 * which the hub tears down, and the CLI and the desktop both wait for that
 * teardown. Nothing here begins one (#523).
 */
function sendQuitUnavailable(reply: FastifyReply): FastifyReply {
	return reply
		.code(501)
		.send({ ok: false, error: "QUIT_UNAVAILABLE", message: "Quit is unavailable" });
}

function sendLoopbackRequired(reply: FastifyReply): FastifyReply {
	return reply.code(403).send({
		error: "LOOPBACK_REQUIRED",
		message: "Shutdown is only accepted from loopback clients",
	});
}

function isLoopbackAddress(ip: string): boolean {
	return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1" || ip.startsWith("127.");
}

export async function startServer(
	server: FastifyInstance,
	options?: StartServerOptions,
): Promise<string> {
	const host = options?.host ?? "127.0.0.1";
	if (options?.port === undefined) {
		return server.listen({ host, port: 0 });
	}

	const basePort = options.port;
	const { address, port } = await listenFromPort(basePort, (port) => server.listen({ host, port }));
	if (port !== basePort) {
		server.log.info({ basePort, port }, "hub: port unavailable, using zero_conf port");
	}
	return address;
}

// ─── Static file helper ────────────────────────────────────────────────────────

/**
 * Register @fastify/static to serve the embedded web client from the
 * `static/` directory adjacent to this module.
 *
 * Graceful degradation: if the directory does not exist (i.e. during
 * development, where Vite serves the UI on a separate port), we simply
 * skip registration without throwing.
 */

/**
 * Register a second @fastify/static instance to serve user-provided fonts
 * from the config directory's `fonts/` subdirectory.
 *
 * The fonts directory is created on startup (mkdir -p) so users can just
 * drop .woff2 files in there.
 */
async function registerUserFonts(server: FastifyInstance, configDir: string): Promise<void> {
	const { mkdirSync } = await import("node:fs");
	const { join } = await import("node:path");
	const fontsDir = join(configDir, "fonts");
	mkdirSync(fontsDir, { recursive: true });

	const fastifyStatic = (await import("@fastify/static")).default;
	await server.register(fastifyStatic, {
		root: fontsDir,
		prefix: "/public/fonts/",
		decorateReply: false, // required for multiple @fastify/static plugins
	});

	server.log.info({ fontsDir }, "serving user fonts from config dir");
}

/**
 * Register a @fastify/static instance to serve user-provided sound files
 * from the config directory's `sounds/` subdirectory.
 *
 * The sounds directory is created on startup (mkdir -p) so users can just
 * drop audio files in there for custom bell sounds.
 */
async function registerUserSounds(server: FastifyInstance, configDir: string): Promise<void> {
	const { mkdirSync } = await import("node:fs");
	const { join } = await import("node:path");
	const soundsDir = join(configDir, "sounds");
	mkdirSync(soundsDir, { recursive: true });

	const fastifyStatic = (await import("@fastify/static")).default;
	await server.register(fastifyStatic, {
		root: soundsDir,
		prefix: "/public/sounds/",
		decorateReply: false, // required for multiple @fastify/static plugins
	});

	server.log.info({ soundsDir }, "serving user sounds from config dir");
}

/**
 * Register a @fastify/static instance to serve wallpaper images
 * from the config directory's `wallpapers/` subdirectory.
 */
async function registerUserWallpapers(server: FastifyInstance, configDir: string): Promise<void> {
	const { mkdirSync } = await import("node:fs");
	const { join } = await import("node:path");
	const wallpapersDir = join(configDir, "wallpapers");
	mkdirSync(wallpapersDir, { recursive: true });

	const fastifyStatic = (await import("@fastify/static")).default;
	await server.register(fastifyStatic, {
		root: wallpapersDir,
		prefix: "/public/wallpapers/",
		decorateReply: false,
		setHeaders: (reply) => {
			reply.header("X-Content-Type-Options", "nosniff");
		},
	});

	server.log.info({ wallpapersDir }, "serving user wallpapers from config dir");
}

async function registerStaticIfExists(server: FastifyInstance): Promise<void> {
	const { existsSync } = await import("node:fs");
	const { join, dirname } = await import("node:path");
	const { fileURLToPath } = await import("node:url");

	// Resolve static/ relative to this source file:
	// - In the compiled dist/ tree: dist/server.js → ../../static/ (i.e. package root/static/)
	// - In source under src/: src/server.ts → ../../static/ (same result)
	const thisFile = fileURLToPath(import.meta.url);
	const staticDir = join(dirname(thisFile), "..", "static");

	if (!existsSync(staticDir)) {
		server.log.debug(
			{ staticDir },
			"static dir not found — skipping static file serving (dev mode)",
		);
		return;
	}

	// Only the files found there are served: a missing asset is a 404 (#561).
	await registerWebUiDirectory(server, staticDir);

	server.log.info({ staticDir }, "serving web UI from static dir");
}
