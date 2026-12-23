import type {
	TransferCancelMessage,
	TransferDiscardMessage,
	TransferResolveMessage,
	TransferResumeMessage,
	TransferRetryMessage,
	TransferStartMessage,
} from "@lasterm/shared";
import type { WsHandlerContext } from "./types.js";

export type TransferMessage =
	| TransferStartMessage
	| TransferResolveMessage
	| TransferRetryMessage
	| TransferCancelMessage
	| TransferResumeMessage
	| TransferDiscardMessage;

/**
 * TRANSFER_START, _RESOLVE, _RETRY and _CANCEL (#833), _RESUME and _DISCARD
 * (#860): handed to the transfer service, which checks the write lock as
 * INPUT does and answers.
 *
 * Nothing is logged: the messages hold paths and names, which are the user's.
 */
export function handleTransfer(msg: TransferMessage, ctx: WsHandlerContext): void {
	const transfers = ctx.transfers;
	// Only routes registered without a transfer service lack it; the hub always has one.
	if (transfers === undefined) return;
	const requester = { clientId: ctx.clientId, tokenId: ctx.tokenId };
	const failed = (error: unknown) => {
		ctx.log.error(
			{ msgType: msg.type, errorName: error instanceof Error ? error.name : typeof error },
			"transfer: request failed unexpectedly",
		);
	};
	try {
		switch (msg.type) {
			case "TRANSFER_START":
				void transfers.service.start(requester, msg).catch(failed);
				break;
			case "TRANSFER_RESOLVE":
				transfers.service.resolve(requester, msg);
				break;
			case "TRANSFER_RETRY":
				void transfers.service.retry(requester, msg).catch(failed);
				break;
			case "TRANSFER_CANCEL":
				transfers.service.cancel(requester, msg);
				break;
			case "TRANSFER_RESUME":
				void transfers.service.resume(requester, msg).catch(failed);
				break;
			case "TRANSFER_DISCARD":
				void transfers.service.discard(requester, msg).catch(failed);
				break;
		}
	} catch (error) {
		failed(error);
	}
}
