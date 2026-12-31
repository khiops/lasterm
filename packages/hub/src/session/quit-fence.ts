import type { SharedSessionContext } from "./session-context.js";

type FencedContext = Pick<SharedSessionContext, "quitState" | "quitEpoch" | "stopping">;

declare const quitFenceBrand: unique symbol;

/**
 * Capability captured while the hub is still running.  It is deliberately
 * opaque: only captureQuitFence can create one, and every revival commit
 * consumes one immediately before it mutates visible state.
 */
export type QuitFence = number & { readonly [quitFenceBrand]: true };

/**
 * The fence's refusal, once a quit begins or once the hub that stops closes its
 * sessions (`stopping`). A caller may turn it into an answer of its own.
 */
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
	if (ctx.stopping || !isQuitFenceCurrent(ctx, epoch)) throw new HubQuittingError();
}

/**
 * Whether no quit began since. A plain stop does not count: the daemon keeps a terminal
 * whose start it confirms meanwhile, and the next hub needs its record.
 */
export function isQuitFenceCurrent(
	ctx: Pick<SharedSessionContext, "quitState" | "quitEpoch">,
	epoch: QuitFence,
): boolean {
	return ctx.quitState !== "QUITTING" && ctx.quitEpoch === epoch;
}
