/** Whether this code is running inside the desktop webview rather than a browser. */
export function isTauriRuntime(): boolean {
	return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function isWindowsDesktop(): boolean {
	return isTauriRuntime() && navigator.userAgent.includes("Windows");
}

/** Leave editable controls to WebView2, even inside a pane with its own menu. */
export function keepNativeEditorMenu(event: MouseEvent): void {
	const target = event.target;
	if (!(target instanceof HTMLElement) || target.classList.contains("xterm-helper-textarea"))
		return;
	if (target.isContentEditable || target.matches("input, textarea")) event.stopPropagation();
}
