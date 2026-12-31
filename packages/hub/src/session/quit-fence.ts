import type { SharedSessionContext } from "./session-context.js";

/** A quit and a plain stop of the hub both end what the fence lets through. */
type FencedContext = Pick<SharedSessionContext, "quitState" | "quitEpoch" | "stopping">;

declare const quitFenceBrand: unique symbol;

/**
 * Capability captured while the hub is still running.  It is deliberately
 * opaque: only captureQuitFence can create one, and every revival commit
 * consumes one immediately before it mutates visible state.
 */
export type QuitFence = number & { readonly [quitFenceBrand]: true };

/** Deterministic refusal returned by all local revival operations after a quit or a stop begins. */
export class HubQuittingError extends Error {
	readonly code = "HUB_QUITTING" as const;

	constructor() {
		super("Hub is quitting; local work cannot be started or restarted");
		this.name = "HubQuittingError";
	}
}

/** Capture the hub generation at an operation boundary. */
export function captureQuitFence(ctx: FencedContext): QuitFence {
	if (ctx.stopping || ctx.quitState === "QUITTING") throw new HubQuittingError();
	return ctx.quitEpoch as QuitFence;
}

/** Revalidate immediately before an irreversible action or state commit. */
export function assertQuitFence(ctx: FencedContext, epoch: QuitFence): void {
	if (!isQuitFenceCurrent(ctx, epoch)) throw new HubQuittingError();
}

export function isQuitFenceCurrent(ctx: FencedContext, epoch: QuitFence): boolean {
	return !ctx.stopping && ctx.quitState !== "QUITTING" && ctx.quitEpoch === epoch;
}
