/**
 * Whether someone disconnected this window's device from the list of devices (#96).
 *
 * From then on the window dials no more and never loads itself again: it waits for the person in
 * front of it to choose "Reconnect", which loads the page anew. So it is kept in this page's memory
 * alone: a reload starts without it, and another window of the same browser never had it.
 */
import { type Ref, readonly, ref } from "vue";

const disconnected = ref(false);

export const windowDisconnected: Readonly<Ref<boolean>> = readonly(disconnected);

export function markWindowDisconnected(): void {
	disconnected.value = true;
}

/** For tests only: the page as it loads. */
export function resetWindowDisconnectedForTests(): void {
	disconnected.value = false;
}
