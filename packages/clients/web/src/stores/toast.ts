import { defineStore } from "pinia";
import { computed, shallowRef } from "vue";

/** A button in a toast: "Show", which opens what the toast is about (#837). */
export interface ToastAction {
	label: string;
	run: () => void;
	/** The toast stays when its button is pressed: `run` dismisses it once its work succeeded (#1214). */
	keepOpen?: boolean;
}

export interface ToastMessage {
	id: number;
	level: "error" | "warning" | "info";
	text: string;
	action?: ToastAction;
	/** Called when the user closes the toast with its close button, and only then (#1214). */
	onUserDismiss?: () => void;
}

type ToastText = string | (() => string);
type QueuedAction = Omit<ToastAction, "label"> & { label: ToastText };
type QueuedToast = Omit<ToastMessage, "text" | "action"> & {
	text: ToastText;
	action?: QueuedAction;
};

function render(text: ToastText): string {
	return typeof text === "function" ? text() : text;
}

let nextId = 1;

/**
 * Minimal in-app toast store.
 * Components can subscribe to `messages` and render them in a toast container.
 */
export const useToastStore = defineStore("toast", () => {
	const queue = shallowRef<QueuedToast[]>([]);
	const messages = computed<ToastMessage[]>(() =>
		queue.value.map(({ text, action, ...entry }) => ({
			...entry,
			text: render(text),
			...(action && { action: { ...action, label: render(action.label) } }),
		})),
	);

	/**
	 * Show a toast, and return its id. It goes after `durationMs`; with `null`
	 * it stays until its owner dismisses it, as a paste's progress does (#1014).
	 */
	function show(
		level: ToastMessage["level"],
		text: ToastText,
		durationMs: number | null = 5000,
		action?: QueuedAction,
		onUserDismiss?: () => void,
	): number {
		const id = nextId++;
		queue.value = [
			...queue.value,
			{
				id,
				level,
				text,
				...(action ? { action } : {}),
				...(onUserDismiss ? { onUserDismiss } : {}),
			},
		];
		if (durationMs !== null) setTimeout(() => dismiss(id), durationMs);
		return id;
	}

	/** Change a shown toast's text; a toast already gone stays gone (#1014). */
	function update(id: number, text: ToastText): void {
		queue.value = queue.value.map((m) => (m.id === id ? { ...m, text } : m));
	}

	function dismiss(id: number): void {
		queue.value = queue.value.filter((m) => m.id !== id);
	}

	/** Its close button: the toast goes, and its owner hears the user closed it. */
	function close(id: number): void {
		const message = queue.value.find((m) => m.id === id);
		dismiss(id);
		message?.onUserDismiss?.();
	}

	/** Its button: what it does, and the toast goes, unless its action keeps it open. */
	function act(id: number): void {
		const message = queue.value.find((m) => m.id === id);
		if (!message?.action?.keepOpen) dismiss(id);
		message?.action?.run();
	}

	return { messages, show, update, dismiss, close, act };
});
