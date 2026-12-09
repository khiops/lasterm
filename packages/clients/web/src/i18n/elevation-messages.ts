import type { LocalizedMessage } from "./messages.js";

export const elevationMessages = {
	method: ["Method", "Méthode", "Método", "Methode", "Método", "方式", "方法"],
	description: [
		"Elevation method for {os} hosts",
		"Méthode d’élévation des privilèges sur les hôtes {os}",
		"Método de elevación de privilegios para hosts {os}",
		"Methode zur Rechteerhöhung auf {os}-Hosts",
		"Método de elevação de privilégios para hosts {os}",
		"{os} 主机的提权方式",
		"{os} ホストの権限昇格方法",
	],
	custom: [
		"Custom",
		"Personnalisée",
		"Personalizado",
		"Benutzerdefiniert",
		"Personalizado",
		"自定义",
		"カスタム",
	],
	customCommand: [
		"Custom Command",
		"Commande personnalisée",
		"Comando personalizado",
		"Benutzerdefinierter Befehl",
		"Comando personalizado",
		"自定义命令",
		"カスタムコマンド",
	],
	customPlaceholder: [
		"Select 'Custom' method to configure",
		"Sélectionnez la méthode « Personnalisée »",
		"Selecciona el método «Personalizado» para configurarlo",
		"Zum Konfigurieren „Benutzerdefiniert“ auswählen",
		"Selecione o método “Personalizado” para configurar",
		"选择“自定义”方式进行配置",
		"設定するには「カスタム」を選択",
	],
} as const satisfies Record<string, LocalizedMessage>;
