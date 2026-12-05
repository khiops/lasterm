import type {
	Channel,
	ChannelEndReason,
	ChannelGroup,
	ChannelStatus,
	Host,
	HostArch,
	HostGroup,
	HostLaunchProfileOverride,
	HostOs,
	LaunchProfile,
	Session,
	SessionStatus,
} from "@lasterm/shared";
import { ChannelGroupsDAL } from "./channel-groups-dal.js";
import { ChannelsDAL } from "./channels-dal.js";
import { HostsDAL } from "./hosts-dal.js";
import {
	type HostMenuProfile,
	LaunchProfilesDAL,
	type LaunchProfileUpdate,
} from "./launch-profiles-dal.js";
import type {
	CreateChannelInput,
	CreateHostInput,
	CreateSessionInput,
	PairingCodeRow,
} from "./meta-types.js";
import { PairRateLimitsDAL } from "./pair-rate-limits-dal.js";
import { PairingCodesDAL } from "./pairing-codes-dal.js";
import { SessionsDAL, type SshDaemonEndpoint } from "./sessions-dal.js";
import type { Database } from "./sqlite.js";
import { SshPortsDAL } from "./ssh-ports-dal.js";

// Re-export input types so existing callers can continue importing from meta.ts
export type { CreateChannelInput, CreateHostInput, CreateSessionInput, PairingCodeRow };

// Re-export sub-DAL classes for consumers that want direct access
export {
	ChannelGroupsDAL,
	ChannelsDAL,
	HostsDAL,
	LaunchProfilesDAL,
	PairingCodesDAL,
	PairRateLimitsDAL,
	SessionsDAL,
};

// ─── MetaDAL — facade over domain-specific DALs ──────────────────────────────

export class MetaDAL {
	readonly hosts: HostsDAL;
	readonly channelGroups: ChannelGroupsDAL;
	readonly sessions: SessionsDAL;
	readonly channels: ChannelsDAL;
	readonly launchProfiles: LaunchProfilesDAL;
	readonly pairingCodes: PairingCodesDAL;
	readonly pairRateLimits: PairRateLimitsDAL;
	readonly sshPorts: SshPortsDAL;

	constructor(private db: Database) {
		this.hosts = new HostsDAL(db);
		this.channelGroups = new ChannelGroupsDAL(db);
		this.sessions = new SessionsDAL(db);
		this.channels = new ChannelsDAL(db);
		this.launchProfiles = new LaunchProfilesDAL(db);
		this.pairingCodes = new PairingCodesDAL(db);
		this.pairRateLimits = new PairRateLimitsDAL(db);
		this.sshPorts = new SshPortsDAL(db);
	}

	finishSshDaemonMigration(
		hostId: string,
		sessionId: string,
		pending: SshDaemonEndpoint,
		channels: readonly string[],
	): void {
		this.db.transaction(() => {
			const protect = this.db.prepare("INSERT OR IGNORE INTO ssh_detached_terminals VALUES (?)");
			for (const channelId of channels) {
				this.updateChannelStatus(channelId, "dead", undefined, "ssh_daemon_detached");
				protect.run(channelId);
			}
			this.sessions.saveSshDaemonEndpoint(hostId, {
				...pending,
				sessionId,
				recovering: 2,
				migrationState: "completed",
				launchDeadline: null,
			});
		})();
	}

	isDetachedSshTerminal(channelId: string): boolean {
		return (
			this.db
				.prepare("SELECT 1 FROM ssh_detached_terminals WHERE channel_id = ?")
				.get(channelId) !== undefined
		);
	}

	// ─── Hosts ──────────────────────────────────────────────────────────────

	createHost(input: CreateHostInput): Host {
		return this.hosts.createHost(input);
	}

	getHost(id: string): Host | undefined {
		return this.hosts.getHost(id);
	}

	getHostByLabel(label: string): Host | undefined {
		return this.hosts.getHostByLabel(label);
	}

	listLocalHosts(): Host[] {
		return this.hosts.listLocalHosts();
	}

	listHosts(limit?: number, offset?: number): Host[] {
		return this.hosts.listHosts(limit, offset);
	}

	countHosts(): number {
		return this.hosts.countHosts();
	}

	updateHost(id: string, input: Partial<CreateHostInput>): Host {
		return this.hosts.updateHost(id, input);
	}

	updateHostOsArch(id: string, os: HostOs, arch: HostArch): void {
		this.hosts.updateHostOsArch(id, os, arch);
	}

	getHostAgentSha256(id: string): string | null {
		return this.hosts.getHostAgentSha256(id);
	}

	updateHostAgentSha256(id: string, sha256: string | null): void {
		this.hosts.updateHostAgentSha256(id, sha256);
	}

	getHostFingerprint(hostId: string, expectedRoute: string | null): string | null {
		return this.hosts.getHostFingerprint(hostId, expectedRoute);
	}

	updateHostProxyFingerprint(
		hostId: string,
		fingerprint: string,
		expectedRoute: string | null,
	): boolean {
		return this.hosts.updateHostProxyFingerprint(hostId, fingerprint, expectedRoute);
	}

	updateHostFingerprint(
		hostId: string,
		fingerprint: string,
		expectedRoute: string | null,
	): boolean {
		return this.hosts.updateHostFingerprint(hostId, fingerprint, expectedRoute);
	}

	deleteHost(id: string): boolean {
		return this.hosts.deleteHost(id);
	}

	deleteCascadeForHost(hostId: string): void {
		// Delete in FK dependency order: cache_index → channels → sessions → channel_groups
		this.db
			.prepare(
				"DELETE FROM cache_index WHERE channel_id IN (SELECT c.id FROM channels c JOIN sessions s ON c.session_id = s.id WHERE s.host_id = ?)",
			)
			.run(hostId);
		this.db
			.prepare(
				"DELETE FROM channels WHERE session_id IN (SELECT id FROM sessions WHERE host_id = ?)",
			)
			.run(hostId);
		this.db.prepare("DELETE FROM sessions WHERE host_id = ?").run(hostId);
		this.db.prepare("DELETE FROM channel_groups WHERE host_id = ?").run(hostId);
	}

	importHosts(inputs: CreateHostInput[]): Host[] {
		return this.hosts.importHosts(inputs);
	}

	reorderHosts(groupId: string | null, hostIds: string[]): void {
		this.hosts.reorderHosts(groupId, hostIds);
	}

	duplicateHost(id: string): Host | null {
		return this.hosts.duplicateHost(id);
	}

	listHostGroupEntities(limit?: number, offset?: number): HostGroup[] {
		return this.hosts.listHostGroupEntities(limit, offset);
	}

	countHostGroupEntities(): number {
		return this.hosts.countHostGroupEntities();
	}

	createHostGroup(name: string, color?: string | null): HostGroup {
		return this.hosts.createHostGroup(name, color);
	}

	getHostGroupEntity(id: string): HostGroup | null {
		return this.hosts.getHostGroupEntity(id);
	}

	updateHostGroup(id: string, fields: { name?: string; color?: string | null }): HostGroup | null {
		return this.hosts.updateHostGroup(id, fields);
	}

	deleteHostGroupEntity(id: string): boolean {
		return this.hosts.deleteHostGroupEntity(id);
	}

	reorderHostGroups(groupIds: string[]): void {
		this.hosts.reorderHostGroups(groupIds);
	}

	getHostProfile(id: string): string | null {
		return this.hosts.getHostProfile(id);
	}

	updateHostProfile(id: string, profileJson: string | null): boolean {
		return this.hosts.updateHostProfile(id, profileJson);
	}

	updateHostDiscoveredShells(hostId: string, shells: string[], reportedDefault?: string): void {
		this.hosts.updateHostDiscoveredShells(hostId, shells, reportedDefault);
	}

	// ─── Groups ─────────────────────────────────────────────────────────────

	listGroups(hostId: string): ChannelGroup[] {
		return this.channelGroups.listGroups(hostId);
	}

	createGroup(hostId: string, name: string): ChannelGroup {
		return this.channelGroups.createGroup(hostId, name);
	}

	reorderGroups(hostId: string, groupIds: string[]): void {
		this.channelGroups.reorderGroups(hostId, groupIds);
	}

	renameGroup(id: string, name: string): boolean {
		return this.channelGroups.renameGroup(id, name);
	}

	deleteGroup(id: string): boolean {
		return this.channelGroups.deleteGroup(id);
	}

	updateChannelGroupId(channelId: string, groupId: string | null): boolean {
		return this.channelGroups.updateChannelGroupId(channelId, groupId);
	}

	// ─── Sessions ───────────────────────────────────────────────────────────

	createSession(input: CreateSessionInput): void {
		this.sessions.createSession(input);
	}

	getSession(id: string): Session | undefined {
		return this.sessions.getSession(id);
	}

	listSessions(hostId?: string): Session[] {
		return this.sessions.listSessions(hostId);
	}

	listOpenSessions(hostId?: string): Session[] {
		return this.sessions.listOpenSessions(hostId);
	}

	sweepSessions(heldIds: readonly string[]): { closed: number; deleted: number } {
		return this.sessions.sweepSessions(heldIds);
	}

	updateSessionStatus(id: string, status: SessionStatus): void {
		this.sessions.updateSessionStatus(id, status);
	}

	deleteSession(id: string): void {
		this.sessions.deleteSession(id);
	}

	markAllSessionsClosed(): number {
		return this.sessions.markAllSessionsClosed();
	}

	markHostSessionDisconnected(hostId: string): number {
		return this.sessions.markHostSessionDisconnected(hostId);
	}

	// ─── Channels ───────────────────────────────────────────────────────────

	createChannel(input: CreateChannelInput): void {
		this.channels.createChannel(input);
	}

	getChannel(id: string): Channel | undefined {
		return this.channels.getChannel(id);
	}

	hasChannel(id: string): boolean {
		return this.channels.hasChannel(id);
	}

	getChannelWithHost(
		channelId: string,
	): { channel: Channel; hostId: string; hostType: string } | null {
		return this.channels.getChannelWithHost(channelId);
	}

	listChannelHosts(): Map<string, string> {
		return this.channels.listChannelHosts();
	}

	listChannels(sessionId?: string): Channel[] {
		return this.channels.listChannels(sessionId);
	}

	listChannelsOnHost(hostId: string): Channel[] {
		return this.channels.listChannelsOnHost(hostId);
	}

	listDeadChannelIds(hostId?: string): string[] {
		return this.channels.listDeadChannelIds(hostId);
	}

	/** `endReason` with `dead` only, when the hub ended it itself (#592). */
	updateChannelStatus(
		id: string,
		status: ChannelStatus,
		exitCode?: number,
		endReason?: ChannelEndReason,
	): void {
		this.channels.updateChannelStatus(id, status, exitCode, endReason);
	}

	listEndedChannelsForSync(): ReturnType<ChannelsDAL["listEndedChannelsForSync"]> {
		return this.channels.listEndedChannelsForSync();
	}

	reviveChannel(id: string, sessionId: string, cols: number, rows: number): boolean {
		return this.channels.reviveChannel(id, sessionId, cols, rows);
	}

	updateChannelDimensions(id: string, cols: number, rows: number): boolean {
		return this.channels.updateChannelDimensions(id, cols, rows);
	}

	updateChannelTitle(id: string, title: string | null): boolean {
		return this.channels.updateChannelTitle(id, title);
	}

	clearRunTitles(channelId: string): void {
		this.channels.clearRunTitles(channelId);
	}

	updateDynamicTitle(channelId: string, title: string): void {
		this.channels.updateDynamicTitle(channelId, title);
	}

	updateProcessTitle(channelId: string, title: string): void {
		this.channels.updateProcessTitle(channelId, title);
	}

	updateChannelConfig(
		channelId: string,
		config: Parameters<ChannelsDAL["updateChannelConfig"]>[1],
	): boolean {
		return this.channels.updateChannelConfig(channelId, config);
	}

	deleteChannel(id: string): void {
		this.channels.deleteChannel(id);
	}

	getChannelProfile(id: string): string | null {
		return this.channels.getChannelProfile(id);
	}

	updateChannelProfile(id: string, profileJson: string | null): boolean {
		return this.channels.updateChannelProfile(id, profileJson);
	}

	setWelcomeChannel(channelId: string): boolean {
		return this.channels.setWelcomeChannel(channelId);
	}

	clearWelcomeChannel(channelId: string): boolean {
		return this.channels.clearWelcomeChannel(channelId);
	}

	getWelcomeChannel(hostId: string): Channel | undefined {
		return this.channels.getWelcomeChannel(hostId);
	}

	markAllChannelsDead(): number {
		return this.channels.markAllChannelsDead();
	}

	listAliveChannelsWithHost(): Array<{
		id: string;
		sessionId: string;
		/** null for a terminal with no shell of its own (#583). */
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
		return this.channels.listAliveChannelsWithHost();
	}

	markHostChannelsOrphan(hostId: string): number {
		return this.channels.markHostChannelsOrphan(hostId);
	}

	listStaleDeadChannelIds(before: string): string[] {
		return this.channels.listStaleDeadChannelIds(before);
	}

	updateCacheIndex(channelId: string, snapshotChunkId: string, lastSeq: number): void {
		this.channels.updateCacheIndex(channelId, snapshotChunkId, lastSeq);
	}

	// ─── Pairing Codes ───────────────────────────────────────────────────────

	createPairingCode(id: string, codeHash: string, createdAt: string, expiresAt: string): void {
		this.pairingCodes.createPairingCode(id, codeHash, createdAt, expiresAt);
	}

	getPairingCodeByHash(codeHash: string): PairingCodeRow | undefined {
		return this.pairingCodes.getPairingCodeByHash(codeHash);
	}

	markPairingCodeUsed(id: string, usedAt: string, usedByIp: string): void {
		this.pairingCodes.markPairingCodeUsed(id, usedAt, usedByIp);
	}

	countActivePairingCodes(): number {
		return this.pairingCodes.countActivePairingCodes();
	}

	deleteUnredeemedPairingCodes(): void {
		this.pairingCodes.deleteUnredeemedPairingCodes();
	}

	// ─── Pair Rate Limits ────────────────────────────────────────────────────

	checkAndIncrementPairRate(ip: string, maxAttempts: number, windowMs: number): boolean {
		return this.pairRateLimits.checkAndIncrement(ip, maxAttempts, windowMs);
	}

	cleanExpiredPairRates(windowMs: number): void {
		this.pairRateLimits.cleanExpired(windowMs);
	}

	// ─── Launch Profiles ─────────────────────────────────────────────────────

	createLaunchProfile(input: Omit<LaunchProfile, "id" | "createdAt" | "updatedAt">): LaunchProfile {
		return this.launchProfiles.createLaunchProfile(input);
	}

	getLaunchProfile(id: string): LaunchProfile | undefined {
		return this.launchProfiles.getLaunchProfile(id);
	}

	getLaunchProfileByName(name: string): LaunchProfile | undefined {
		return this.launchProfiles.getLaunchProfileByName(name);
	}

	listLaunchProfiles(limit?: number, offset?: number): LaunchProfile[] {
		return this.launchProfiles.listLaunchProfiles(limit, offset);
	}

	countLaunchProfiles(): number {
		return this.launchProfiles.countLaunchProfiles();
	}

	updateLaunchProfile(id: string, updates: LaunchProfileUpdate): LaunchProfile | undefined {
		return this.launchProfiles.updateLaunchProfile(id, updates);
	}

	deleteLaunchProfile(id: string): boolean {
		return this.launchProfiles.deleteLaunchProfile(id);
	}

	reorderLaunchProfiles(ids: string[]): void {
		this.launchProfiles.reorderLaunchProfiles(ids);
	}

	listHostProfiles(hostId: string, hostOs: string): HostMenuProfile[] {
		return this.launchProfiles.listHostProfiles(hostId, hostOs);
	}

	upsertHostProfileOverride(
		hostId: string,
		profileId: string,
		overrideType: string,
		sortOrder?: number,
		setByUser?: boolean,
	): void {
		this.launchProfiles.upsertHostProfileOverride(
			hostId,
			profileId,
			overrideType,
			sortOrder,
			setByUser,
		);
	}

	deleteHostProfileOverride(hostId: string, profileId: string): boolean {
		return this.launchProfiles.deleteHostProfileOverride(hostId, profileId);
	}

	getHostLaunchProfileOverride(
		hostId: string,
		profileId: string,
	): HostLaunchProfileOverride | undefined {
		return this.launchProfiles.getHostLaunchProfileOverride(hostId, profileId);
	}

	getHostDefaultOverride(hostId: string): HostLaunchProfileOverride | undefined {
		return this.launchProfiles.getHostDefaultOverride(hostId);
	}
}
