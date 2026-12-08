import type { LocalizedMessage } from "./messages.js";

export const pasteStreamMessages = {
	progress: [
		"Pasting {sent} of {total} ({percent} %)",
		"Collage de {sent} sur {total} ({percent} %)",
		"Pegando {sent} de {total} ({percent} %)",
		"Einfügen läuft: {sent} von {total} ({percent} %)",
		"Colando {sent} de {total} ({percent}%)",
		"正在粘贴 {sent} / {total}（{percent}%）",
		"貼り付け中: {sent} / {total}（{percent}%）",
	],
	bytes: [
		"{count} bytes",
		"{count} octets",
		"{count} bytes",
		"{count} Byte",
		"{count} bytes",
		"{count} 字节",
		"{count} バイト",
	],
	minimum: [
		"at least {received}",
		"au moins {received}",
		"al menos {received}",
		"mindestens {received}",
		"pelo menos {received}",
		"至少 {received}",
		"少なくとも {received}",
	],
	interrupted: [
		"Paste interrupted: {received} of {total} reached the terminal.",
		"Collage interrompu : {received} sur {total} sont parvenus au terminal.",
		"Pegado interrumpido: llegaron al terminal {received} de {total}.",
		"Einfügen unterbrochen: {received} von {total} sind im Terminal angekommen.",
		"Colagem interrompida: {received} de {total} chegaram ao terminal.",
		"粘贴已中断：终端收到了 {total} 中的 {received}。",
		"貼り付けが中断されました。{total} のうち {received} がターミナルに届きました。",
	],
	cancelled: [
		"Paste cancelled: {received} of {total} reached the terminal.",
		"Collage annulé : {received} sur {total} sont parvenus au terminal.",
		"Pegado cancelado: llegaron al terminal {received} de {total}.",
		"Einfügen abgebrochen: {received} von {total} sind im Terminal angekommen.",
		"Colagem cancelada: {received} de {total} chegaram ao terminal.",
		"粘贴已取消：终端收到了 {total} 中的 {received}。",
		"貼り付けが取り消されました。{total} のうち {received} がターミナルに届きました。",
	],
} satisfies Record<string, LocalizedMessage>;
