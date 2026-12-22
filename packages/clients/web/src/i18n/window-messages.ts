import type { LocalizedMessage } from "./messages.js";

/** The window's own controls. */
export const windowMessages = {
	minimize: ["Minimize", "Réduire", "Minimizar", "Minimieren", "Minimizar", "最小化", "最小化"],
	maximize: ["Maximize", "Agrandir", "Maximizar", "Maximieren", "Maximizar", "最大化", "最大化"],
	restore: [
		"Restore",
		"Restaurer",
		"Restaurar",
		"Wiederherstellen",
		"Restaurar",
		"还原",
		"元に戻す",
	],
	close: ["Close", "Fermer", "Cerrar", "Schließen", "Fechar", "关闭", "閉じる"],
	dismissNotice: [
		"Dismiss",
		"Masquer",
		"Descartar",
		"Ausblenden",
		"Dispensar",
		"忽略",
		"通知を閉じる",
	],
	newTab: [
		"New tab",
		"Nouvel onglet",
		"Nueva pestaña",
		"Neuer Tab",
		"Nova aba",
		"新标签页",
		"新しいタブ",
	],
	seeThrough: [
		"See through",
		"Transparent",
		"Transparente",
		"Durchsichtig",
		"Transparente",
		"透视",
		"透過",
	],
} satisfies Record<string, LocalizedMessage>;

/** A window background, named by its effect; see through when there is none. */
export const windowEffectMessages: Readonly<Record<string, LocalizedMessage>> = {
	none: windowMessages.seeThrough,
	mica: ["Mica", "Mica", "Mica", "Mica", "Mica", "云母", "マイカ"],
	acrylic: ["Acrylic", "Acrylique", "Acrílico", "Acryl", "Acrílico", "亚克力", "アクリル"],
};
