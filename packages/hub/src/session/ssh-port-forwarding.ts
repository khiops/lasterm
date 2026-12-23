import { createServer, type Server, type Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import type {
	Host,
	SshPortInput,
	SshPortStatus,
	SshPortTestResult,
	SshPortView,
} from "@lasterm/shared";
import type { ClientChannel } from "ssh2";
import type { MetaDAL } from "../storage/meta.js";
import type { SshPortRule } from "../storage/ssh-ports-dal.js";
import { type SshAgent, SshTcpOpenError } from "./ssh-agent.js";
import { savedForwardingRoute } from "./ssh-port-route.js";

const CHANNEL_CLOSE_TIMEOUT_MS = 1_000;

interface AcceptedTransport {
	agent: SshAgent;
	route: string | null;
	epoch: number;
}

interface Binding {
	rule: SshPortRule;
	agent: SshAgent;
	status: SshPortStatus;
	abort: AbortController;
	server?: Server;
	flows: Map<Socket, ClientChannel | undefined>;
}

interface HostPorts {
	route: string | null;
	requireReconnect: boolean;
	ready: AcceptedTransport | undefined;
}

export class SshPortHostError extends Error {
	constructor(readonly status: 404 | 409) {
		super(status === 404 ? "Host or SSH port rule not found." : "This host does not use SSH.");
	}
}

/** Owns listeners and their streams, independently of terminal adoption. */
export class SshPortForwarding {
	private readonly accepted = new Map<string, AcceptedTransport>();
	private readonly bindings = new Map<string, Binding>();
	private readonly closing = new Map<number, Promise<void>>();
	private readonly closingChannels = new Set<Promise<void>>();
	private closed = false;

	constructor(
		private readonly meta: MetaDAL,
		private readonly currentAgent: (hostId: string) => SshAgent | null,
		private readonly routeNotice: (hostId: string, label: string) => void,
		private readonly runtimeError: (hostId: string) => void,
	) {}

	routeForAuthorization(host: Host): string | null {
		try {
			return savedForwardingRoute(host, this.meta);
		} catch {
			this.runtimeError(host.id);
			return null;
		}
	}

	accept(hostId: string, agent: SshAgent, requestedRoute: string | null): void {
		if (this.closed || this.currentAgent(hostId) !== agent) return;
		this.run(hostId, () => {
			const view = this.context(hostId);
			// A dial may have completed after its saved route changed.
			if (
				requestedRoute !== null &&
				view.requireReconnect &&
				view.route === requestedRoute &&
				agent.forwardingRoute === requestedRoute
			) {
				try {
					this.meta.sshPorts.authorizeExisting(hostId, requestedRoute);
				} catch {
					this.runtimeError(hostId);
				}
			}
			const previous = this.accepted.get(hostId);
			if (previous?.agent !== agent) {
				if (previous) this.release(hostId, previous.agent);
				this.accepted.set(hostId, { agent, route: view.route, epoch: 0 });
				agent.prependOnceListener("close", () => this.release(hostId, agent));
			}
			this.reconcile(hostId);
		});
	}

	release(hostId: string, agent: unknown): void {
		if (this.accepted.get(hostId)?.agent !== agent) return;
		this.accepted.delete(hostId);
		this.retireHostBindings(hostId, agent);
	}

	private retireHostBindings(hostId: string, agent: unknown): void {
		for (const bind of this.bindings.values()) {
			if (bind.rule.host_id === hostId && bind.agent === agent) this.retire(bind);
		}
	}

	hostsChanged(): void {
		for (const [hostId, transport] of this.accepted) {
			this.run(hostId, () => {
				const host = this.meta.getHost(hostId);
				if (!host) {
					this.release(hostId, transport.agent);
					return;
				}
				const route = host.type === "ssh" ? savedForwardingRoute(host, this.meta) : null;
				if (route !== transport.route) {
					transport.route = route;
					transport.epoch += 1;
					const interrupted = [...this.bindings.values()].some(
						(bind) => bind.rule.host_id === hostId && bind.status === "listening",
					);
					if (host.type !== "ssh") this.retireHostBindings(hostId, transport.agent);
					else this.reconcile(hostId);
					if (interrupted) this.routeNotice(hostId, host.label);
				}
			});
		}
	}

	async shutdown(): Promise<void> {
		this.closed = true;
		this.accepted.clear();
		for (const bind of this.bindings.values()) this.retire(bind);
		await Promise.all(this.closing.values());
		if (!this.closingChannels.size) return;
		// Give the peer time to acknowledge channel closure before closing SSH itself.
		const timeout = new AbortController();
		try {
			await Promise.race([
				Promise.all(this.closingChannels),
				delay(CHANNEL_CLOSE_TIMEOUT_MS, undefined, { signal: timeout.signal }),
			]);
		} finally {
			timeout.abort();
		}
	}

	list(hostId: string): SshPortView[] {
		const view = this.context(hostId);
		return this.meta.sshPorts.list(hostId).map((rule) => this.view(rule, view));
	}

	create(hostId: string, input: SshPortInput): SshPortView {
		const current = this.context(hostId);
		const rule = this.meta.sshPorts.create(hostId, input, current.route);
		this.reconcile(hostId);
		return this.view(rule, this.context(hostId));
	}

	update(hostId: string, id: string, input: Partial<SshPortInput>): SshPortView {
		this.context(hostId);
		const rule = this.meta.sshPorts.update(hostId, id, input);
		if (!rule) throw new SshPortHostError(404);
		this.reconcile(hostId);
		return this.view(rule, this.context(hostId));
	}

	remove(hostId: string, id: string): void {
		this.context(hostId);
		if (!this.meta.sshPorts.remove(hostId, id)) throw new SshPortHostError(404);
		const binding = this.bindings.get(id);
		if (binding) this.retire(binding);
	}

	async test(hostId: string, id: string): Promise<SshPortTestResult> {
		const current = this.context(hostId);
		const before = this.getRule(hostId, id);
		const transport = current.ready;
		if (!transport) {
			return {
				result: "unavailable",
				checked_at: new Date().toISOString(),
				...(current.requireReconnect && { diagnostic: "reconnect_required" }),
			};
		}

		const epoch = transport.epoch;
		let diagnostic: SshPortTestResult["diagnostic"];
		try {
			const stream = await transport.agent.openTcpPort(
				before.remote_host,
				before.remote_port,
				new AbortController().signal,
			);
			stream.on("error", () => {});
			stream.destroy();
		} catch (error) {
			diagnostic = error instanceof SshTcpOpenError ? error.diagnostic : "other";
		}
		const latest = this.context(hostId);
		const after = this.getRule(hostId, id);
		const checked_at = new Date().toISOString();
		if (
			latest.ready !== transport ||
			transport.epoch !== epoch ||
			before.revision !== after.revision
		)
			return { result: "unavailable", diagnostic: "stale", checked_at };
		return diagnostic
			? { result: "failed", diagnostic, checked_at }
			: { result: "connected", checked_at };
	}

	private getRule(hostId: string, id: string): SshPortRule {
		const rule = this.meta.sshPorts.get(hostId, id);
		if (!rule) throw new SshPortHostError(404);
		return rule;
	}

	private context(hostId: string): HostPorts {
		const host = this.meta.getHost(hostId);
		if (!host) throw new SshPortHostError(404);
		if (host.type !== "ssh") throw new SshPortHostError(409);
		const route = savedForwardingRoute(host, this.meta);
		const authority = this.meta.sshPorts.authority(hostId);
		const requireReconnect = authority !== undefined && authority !== route;
		const current = this.accepted.get(hostId);
		const ready =
			!this.closed &&
			route !== null &&
			!requireReconnect &&
			current?.agent.forwardingRoute === route &&
			this.currentAgent(hostId) === current.agent
				? current
				: undefined;
		return { route, requireReconnect, ready };
	}

	private view(
		{ id, host_id: _host, revision: _revision, ...input }: SshPortRule,
		state: HostPorts,
	): SshPortView {
		let status: SshPortStatus = "waiting";
		if (state.requireReconnect) status = "reconnect_required";
		else if (!input.enabled) status = "disabled";
		else if (state.ready) status = this.bindings.get(id)?.status ?? "starting";
		return { id, ...input, status };
	}

	private reconcile(hostId: string): void {
		const state = this.context(hostId);
		const rules = this.meta.sshPorts.list(hostId);
		const desired = new Map(rules.filter((rule) => rule.enabled).map((rule) => [rule.id, rule]));
		for (const bind of this.bindings.values()) {
			if (bind.rule.host_id !== hostId) continue;
			const rule = desired.get(bind.rule.id);
			if (state.ready?.agent !== bind.agent || !rule || rule.revision !== bind.rule.revision)
				this.retire(bind);
		}
		if (!state.ready) return;
		for (const rule of desired.values()) {
			if (this.bindings.has(rule.id)) continue;
			const binding: Binding = {
				rule,
				agent: state.ready.agent,
				status: "starting",
				abort: new AbortController(),
				flows: new Map(),
			};
			this.bindings.set(rule.id, binding);
			void this.start(binding);
		}
	}

	private async start(binding: Binding): Promise<void> {
		const { rule, abort } = binding;
		await this.closing.get(rule.local_port);
		if (abort.signal.aborted) return;
		try {
			if (this.context(rule.host_id).ready?.agent !== binding.agent) {
				this.retire(binding);
				return;
			}
			const server = createServer({ allowHalfOpen: true, pauseOnConnect: true }, (socket) => {
				void this.forward(binding, socket);
			});
			binding.server = server;
			server.on("error", (error: NodeJS.ErrnoException) => {
				if (!abort.signal.aborted)
					binding.status = error.code === "EADDRINUSE" ? "port_in_use" : "listen_failed";
			});
			server.once("listening", () => {
				if (!abort.signal.aborted) binding.status = "listening";
			});
			server.listen(rule.local_port, "127.0.0.1");
		} catch {
			if (!abort.signal.aborted) binding.status = "listen_failed";
			this.runtimeError(binding.rule.host_id);
		}
	}

	private async forward(binding: Binding, socket: Socket): Promise<void> {
		const { rule, agent, flows } = binding;
		const abort = new AbortController();
		socket.on("error", () => socket.destroy());
		socket.once("close", () => {
			const stream = flows.get(socket);
			flows.delete(socket);
			abort.abort();
			if (stream) this.closeChannel(stream);
		});
		try {
			if (binding.abort.signal.aborted || this.context(rule.host_id).ready?.agent !== agent) {
				socket.destroy();
				return;
			}
			flows.set(socket, undefined);
			const stream = await agent.openTcpPort(
				rule.remote_host,
				rule.remote_port,
				AbortSignal.any([binding.abort.signal, abort.signal]),
			);
			stream.on("error", () => socket.destroy());
			if (socket.destroyed) {
				this.closeChannel(stream);
				return;
			}
			flows.set(socket, stream);
			stream.once("close", () => {
				if (flows.get(socket) === stream) flows.set(socket, undefined);
				socket.destroySoon();
			});
			socket.pipe(stream).pipe(socket);
			socket.resume();
		} catch {
			socket.destroy();
		}
	}

	private closeChannel(stream: ClientChannel): void {
		const closed = new Promise<void>((resolve) => stream.once("close", resolve));
		this.closingChannels.add(closed);
		void closed.then(() => this.closingChannels.delete(closed));
		stream.destroy();
	}

	private retire(binding: Binding): void {
		const { rule, server } = binding;
		this.bindings.delete(rule.id);
		binding.abort.abort();
		for (const [socket, stream] of binding.flows) {
			binding.flows.delete(socket);
			if (stream) this.closeChannel(stream);
			socket.destroy();
		}
		if (!server) return;
		const closed = new Promise<void>((resolve) => server.close(() => resolve()));
		this.closing.set(rule.local_port, closed);
		void closed.then(() => {
			if (this.closing.get(rule.local_port) === closed) this.closing.delete(rule.local_port);
		});
	}

	private run(hostId: string, action: () => void): void {
		try {
			action();
		} catch {
			this.runtimeError(hostId);
		}
	}
}
