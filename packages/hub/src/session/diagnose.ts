import type { DetailLevel } from "../logging/detail-recorder.js";
import { type Admitted, id, word } from "../logging/detail-values.js";
import type { SharedSessionContext } from "./session-context.js";

type Context = Pick<SharedSessionContext, "channels" | "hubLogger" | "logDetail">;
type Level = Exclude<DetailLevel, "debug">;

/**
 * Say something worth an INFO line or above: in the hub's log with its fields,
 * and in detailed logging with the host it is about and the terminal's id alone
 * (#1339). The message is written in this code, never built from a value, and one
 * of the two ids is there: a line of no host would pass for one of this computer.
 */
export function diagnose<const Message extends string>(
	ctx: Context,
	level: Level,
	message: string extends Message ? never : Message,
	fields: Record<string, unknown> & ({ hostId: string } | { channelId: string }),
): void {
	ctx.hubLogger?.log(level, message, fields);
	const { hostId, channelId } = fields as { hostId?: string; channelId?: string };
	noteDetail(ctx, level, word<Message>(message), hostId, channelId);
}

/** The same, for what has its own way to the hub's log. With no id, it is of the hub itself. */
export function noteDetail(
	ctx: Context,
	level: Level,
	message: Admitted,
	hostId: string | undefined,
	channelId: string | undefined,
): void {
	const about = hostId ?? (channelId && ctx.channels.get(channelId)?.hostId);
	// Whose line it is, nobody can tell any more.
	if (!about && channelId !== undefined) return;
	ctx.logDetail?.note(about || null, level, message, {
		channelId: channelId === undefined ? undefined : id(channelId),
	});
}
