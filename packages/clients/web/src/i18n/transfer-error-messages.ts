import { type LocalizedMessage, message } from "./messages.js";

export const transferErrorMessages = {
	httpStatus: [
		"The hub answered {status}",
		"Le hub a répondu avec le statut {status}",
		"El hub respondió con el estado {status}",
		"Der Hub antwortete mit Status {status}",
		"O hub respondeu com o status {status}",
		"中心服务返回了状态码 {status}",
		"ハブからステータス {status} が返されました",
	],
	disconnected: [
		"Not connected to the hub",
		"Aucune connexion au hub",
		"Sin conexión con el hub",
		"Keine Verbindung zum Hub",
		"Sem conexão com o hub",
		"未连接到中心服务",
		"ハブに接続されていません",
	],
	disconnectedWhileStarting: [
		"The connection to the hub was lost before it answered",
		"La connexion au hub a été perdue avant sa réponse",
		"Se perdió la conexión con el hub antes de que respondiera",
		"Die Verbindung zum Hub wurde vor seiner Antwort getrennt",
		"A conexão com o hub foi perdida antes da resposta",
		"中心服务回复前连接已断开",
		"応答を受け取る前にハブとの接続が切れました",
	],
	remoteError: [
		"{summary}: {detail}",
		"{summary} : {detail}",
		"{summary}: {detail}",
		"{summary}: {detail}",
		"{summary}: {detail}",
		"{summary}：{detail}",
		"{summary}: {detail}",
	],
	fileChanged: [
		"The file changed or was removed since it was dropped",
		"Le fichier a été modifié ou supprimé depuis le dépôt",
		"El archivo se modificó o se eliminó después de soltarlo",
		"Die Datei wurde nach dem Ablegen geändert oder gelöscht",
		"O arquivo foi alterado ou removido depois de ser solto",
		"拖放后文件已更改或删除",
		"ドロップ後にファイルが変更または削除されました",
	],
	noProgress: [
		"The host took none of it",
		"L’hôte n’a accepté aucune donnée",
		"El host no aceptó ningún dato",
		"Der Host hat keine Daten angenommen",
		"O host não aceitou nenhum dado",
		"主机未接收任何数据",
		"ホストはデータを一切受け取りませんでした",
	],
	badAcknowledgment: [
		"The hub's answer had no acked",
		"Il manque le champ acked dans la réponse du hub",
		"Falta el campo acked en la respuesta del hub",
		"In der Hub-Antwort fehlt das Feld acked",
		"A resposta do hub não contém o campo acked",
		"中心服务的回复缺少 acked 字段",
		"ハブの応答に acked がありません",
	],
	uploadFailed: [
		"Upload to {host} failed: {what}",
		"Échec de l’envoi vers {host} : {what}",
		"No se pudo subir a {host}: {what}",
		"Upload zu {host} fehlgeschlagen: {what}",
		"Falha no envio para {host}: {what}",
		"上传到 {host} 失败：{what}",
		"{host} へのアップロードに失敗しました: {what}",
	],
	failedFiles: [
		"{count} files of {upload}",
		"{count} fichiers de {upload}",
		"{count} archivos de {upload}",
		"{count} Dateien aus {upload}",
		"{count} arquivos de {upload}",
		"{upload} 中的 {count} 个文件",
		"{upload} のファイル {count} 件",
	],
	show: ["Show", "Afficher", "Mostrar", "Anzeigen", "Mostrar", "显示", "表示"],
	saveConflictFailed: [
		"The answer could not be saved: it holds this time only",
		"Impossible d’enregistrer le choix : il s’applique uniquement cette fois",
		"No se pudo guardar la elección: solo se aplica esta vez",
		"Die Auswahl wurde nicht gespeichert und gilt nur dieses Mal",
		"Não foi possível salvar a escolha: ela vale apenas desta vez",
		"无法保存所选操作，仅本次有效",
		"選択を保存できませんでした。今回のみ適用されます",
	],
	locateUploadFailed: [
		"{upload}: the hub could not say where it is",
		"{upload} : le hub n’a pas pu retrouver cet envoi",
		"{upload}: el hub no pudo localizar la subida",
		"{upload}: Der Hub konnte den Upload nicht finden",
		"{upload}: o hub não conseguiu localizar o envio",
		"{upload}：中心服务无法找到此上传任务",
		"{upload}: ハブはアップロードを見つけられませんでした",
	],
	resumeOffline: [
		"Not resumed: not connected to the hub",
		"Reprise impossible : aucune connexion au hub",
		"No se reanudó: sin conexión con el hub",
		"Nicht fortgesetzt: keine Verbindung zum Hub",
		"Envio não retomado: sem conexão com o hub",
		"未恢复上传：未连接到中心服务",
		"アップロードを再開できませんでした。ハブに接続されていません",
	],
	discardOffline: [
		"Nothing was discarded: not connected to the hub",
		"Aucun envoi abandonné : aucune connexion au hub",
		"No se descartó nada: sin conexión con el hub",
		"Nichts verworfen: keine Verbindung zum Hub",
		"Nenhum envio descartado: sem conexão com o hub",
		"未放弃任何上传：未连接到中心服务",
		"アップロードを破棄できませんでした。ハブに接続されていません",
	],
	pickerFailed: [
		"The picker failed: {detail}",
		"Échec du sélecteur de fichiers : {detail}",
		"Falló el selector de archivos: {detail}",
		"Die Dateiauswahl ist fehlgeschlagen: {detail}",
		"Falha no seletor de arquivos: {detail}",
		"文件选择器出错：{detail}",
		"ファイル選択に失敗しました: {detail}",
	],
	windowsName: [
		"Invalid Windows name",
		"Nom Windows non valide",
		"Nombre de Windows no válido",
		"Ungültiger Windows-Name",
		"Nome inválido no Windows",
		"Windows 名称无效",
		"Windows で無効な名前",
	],
	windowsCaseClash: [
		"differs from {other} only by case, which Windows takes as the same name",
		"ne diffère de {other} que par la casse, que Windows ignore",
		"solo difiere de {other} en mayúsculas y minúsculas, que Windows no distingue",
		"unterscheidet sich von {other} nur in der Groß- und Kleinschreibung, die Windows bei Namen ignoriert",
		"difere de {other} apenas em maiúsculas e minúsculas, que o Windows não distingue",
		"与 {other} 仅大小写不同，Windows 将其视为相同名称",
		"{other} と大文字・小文字だけが異なり、Windows では同じ名前として扱われます",
	],
	windowsPathTooLong: [
		"the full path would be {length} characters, over Windows' {limit}",
		"le chemin complet ferait {length} caractères, au-delà de la limite Windows de {limit}",
		"la ruta completa tendría {length} caracteres, más que el límite de Windows de {limit}",
		"der vollständige Pfad hätte {length} Zeichen und überschritte das Windows-Limit von {limit}",
		"o caminho completo teria {length} caracteres, acima do limite de {limit} do Windows",
		"完整路径将有 {length} 个字符，超过 Windows 的 {limit} 字符限制",
		"フルパスが {length} 文字になり、Windows の上限 {limit} 文字を超えます",
	],
	/** A new upload refused: another window has write access to the terminal it was dropped on. */
	startNeedsAccess: [
		"Another window has control of this terminal. Nothing was sent. Request write access, then try again.",
		"Une autre fenêtre a la main sur ce terminal. Rien n’a été envoyé. Demandez l’accès en écriture, puis réessayez.",
		"Otra ventana tiene el control de este terminal. No se envió nada. Solicita acceso de escritura e inténtalo de nuevo.",
		"Ein anderes Fenster hat Schreibzugriff auf dieses Terminal. Es wurde nichts gesendet. Fragen Sie Schreibzugriff an und versuchen Sie es dann erneut.",
		"Outra janela está no controle deste terminal. Nada foi enviado. Solicite acesso de escrita e tente novamente.",
		"另一个窗口正在控制此终端。未发送任何内容。请先请求写入权限，然后重试。",
		"別のウィンドウがこのターミナルへの書き込み権限を持っています。何も送信されていません。書き込み権限を要求してから、もう一度お試しください。",
	],
	/** The same files wait in an interrupted upload of another terminal, which another window has. */
	startNeedsAccessElsewhere: [
		"These files belong to an interrupted upload from another terminal, which another window has control of. Nothing was sent. Request write access there, then try again.",
		"Ces fichiers font partie d’un envoi interrompu depuis un autre terminal, sur lequel une autre fenêtre a la main. Rien n’a été envoyé. Demandez-y l’accès en écriture, puis réessayez.",
		"Estos archivos forman parte de una carga interrumpida desde otro terminal, que otra ventana tiene bajo su control. No se envió nada. Solicita allí acceso de escritura e inténtalo de nuevo.",
		"Diese Dateien gehören zu einem unterbrochenen Upload aus einem anderen Terminal, auf das ein anderes Fenster Schreibzugriff hat. Es wurde nichts gesendet. Fragen Sie dort Schreibzugriff an und versuchen Sie es dann erneut.",
		"Estes arquivos fazem parte de um envio interrompido de outro terminal, que está sob o controle de outra janela. Nada foi enviado. Solicite acesso de escrita nesse terminal e tente novamente.",
		"这些文件属于另一个终端中已中断的上传，而另一个窗口正在控制该终端。未发送任何内容。请先在该终端请求写入权限，然后重试。",
		"これらのファイルは、別のターミナルから始めて中断されたアップロードの一部で、そのターミナルへの書き込み権限は別のウィンドウが持っています。何も送信されていません。そのターミナルで書き込み権限を要求してから、もう一度お試しください。",
	],
	/** An interrupted upload that did not resume: another window has write access to its terminal. */
	resumeNeedsAccess: [
		"Another window has control of this terminal. The upload is kept. Request write access to resume it.",
		"Une autre fenêtre a la main sur ce terminal. L’envoi est conservé. Demandez l’accès en écriture pour le reprendre.",
		"Otra ventana tiene el control de este terminal. La carga se conserva. Solicita acceso de escritura para reanudarla.",
		"Ein anderes Fenster hat Schreibzugriff auf dieses Terminal. Der Upload bleibt erhalten. Fragen Sie Schreibzugriff an, um ihn fortzusetzen.",
		"Outra janela está no controle deste terminal. O envio foi mantido. Solicite acesso de escrita para retomá-lo.",
		"另一个窗口正在控制此终端。上传任务已保留。请先请求写入权限，然后继续上传。",
		"別のウィンドウがこのターミナルへの書き込み権限を持っています。アップロードは保持されています。再開するには書き込み権限を要求してください。",
	],
	/** An upload this window sends, whose files left wait for write access. */
	waitsForAccess: [
		"Waiting: another window has control. The upload will go on by itself.",
		"En attente : une autre fenêtre a la main. L’envoi reprendra tout seul.",
		"En espera: otra ventana tiene el control. La carga continuará automáticamente.",
		"Wartet: Ein anderes Fenster hat Schreibzugriff. Der Upload wird automatisch fortgesetzt.",
		"Em espera: outra janela está no controle. O envio continuará automaticamente.",
		"等待中：另一个窗口正在控制。上传将自动继续。",
		"待機中: 別のウィンドウが書き込み権限を持っています。アップロードは自動的に再開されます。",
	],
	uploadFolderUnreadable: [
		"Nothing was uploaded: the folder to upload to could not be read on this terminal's host",
		"Aucun fichier envoyé : le dossier de destination est illisible sur l’hôte de ce terminal",
		"No se subió nada: no se pudo leer la carpeta de destino en el host de este terminal",
		"Nichts hochgeladen: Der Zielordner auf dem Host dieses Terminals konnte nicht gelesen werden",
		"Nada foi enviado: não foi possível ler a pasta de destino no host deste terminal",
		"未上传文件：无法读取此终端主机上的目标文件夹",
		"アップロードできませんでした。この端末のホストにある送信先フォルダーを読み取れませんでした",
	],
} satisfies Record<string, LocalizedMessage>;

const remoteErrors = {
	ALREADY_EXISTS: [
		"Already exists",
		"Existe déjà",
		"Ya existe",
		"Bereits vorhanden",
		"Já existe",
		"已存在",
		"すでに存在します",
	],
	CHANNEL_NOT_FOUND: [
		"Channel not found",
		"Canal introuvable",
		"No se encontró el canal",
		"Kanal nicht gefunden",
		"Canal não encontrado",
		"找不到通道",
		"チャネルが見つかりません",
	],
	FILE_ACCESS_FAILED: [
		"File access failed",
		"Échec de l’accès aux fichiers",
		"No se pudo acceder a los archivos",
		"Dateizugriff fehlgeschlagen",
		"Falha ao acessar os arquivos",
		"文件访问失败",
		"ファイルにアクセスできませんでした",
	],
	HOST_NOT_CONNECTED: [
		"The host is not connected",
		"L’hôte n’est pas connecté",
		"El host no está conectado",
		"Der Host ist nicht verbunden",
		"O host não está conectado",
		"主机未连接",
		"ホストに接続されていません",
	],
	INSUFFICIENT_SPACE: [
		"Insufficient space on the host",
		"Espace insuffisant sur l’hôte",
		"Espacio insuficiente en el host",
		"Nicht genügend Speicherplatz auf dem Host",
		"Espaço insuficiente no host",
		"主机空间不足",
		"ホストの空き容量が不足しています",
	],
	INVALID_ITEMS: [
		"Some upload items are invalid",
		"Certains éléments à envoyer sont invalides",
		"Algunos elementos de la subida no son válidos",
		"Einige Upload-Elemente sind ungültig",
		"Alguns itens do envio são inválidos",
		"部分上传项目无效",
		"アップロードする項目の一部が無効です",
	],
	NOT_A_DIRECTORY: [
		"The destination is not a folder",
		"La destination n’est pas un dossier",
		"El destino no es una carpeta",
		"Das Ziel ist kein Ordner",
		"O destino não é uma pasta",
		"目标不是文件夹",
		"送信先はフォルダーではありません",
	],
	NOT_FOUND: [
		"File or folder not found",
		"Fichier ou dossier introuvable",
		"No se encontró el archivo o la carpeta",
		"Datei oder Ordner nicht gefunden",
		"Arquivo ou pasta não encontrado",
		"找不到文件或文件夹",
		"ファイルまたはフォルダーが見つかりません",
	],
	NO_SPACE: [
		"No space left on the host",
		"Il ne reste plus d’espace sur l’hôte",
		"No queda espacio en el host",
		"Kein freier Speicherplatz auf dem Host",
		"Não há mais espaço no host",
		"主机已无剩余空间",
		"ホストに空き容量がありません",
	],
	PERMISSION_DENIED: [
		"Permission denied",
		"Accès refusé",
		"Permiso denegado",
		"Zugriff verweigert",
		"Permissão negada",
		"权限不足",
		"アクセスが拒否されました",
	],
	TRANSFER_FAILED: [
		"The transfer failed",
		"Échec du transfert",
		"Falló la transferencia",
		"Übertragung fehlgeschlagen",
		"Falha na transferência",
		"传输失败",
		"転送に失敗しました",
	],
	TRANSFER_NOT_FOUND: [
		"The upload cannot go on from this window",
		"L’envoi ne peut pas continuer depuis cette fenêtre",
		"La carga no puede continuar desde esta ventana",
		"Der Upload kann von diesem Fenster aus nicht fortgesetzt werden",
		"O envio não pode continuar a partir desta janela",
		"无法从此窗口继续上传",
		"このウィンドウからはアップロードを続行できません",
	],
	UNSUPPORTED_PATH: [
		"Unsupported path",
		"Chemin non pris en charge",
		"Ruta no admitida",
		"Nicht unterstützter Pfad",
		"Caminho não compatível",
		"不支持此路径",
		"このパスには対応していません",
	],
	WRITE_LOCK_DENIED: [
		"This window does not have write access to this terminal",
		"Cette fenêtre n’a pas l’accès en écriture à ce terminal",
		"Esta ventana no tiene acceso de escritura a este terminal",
		"Dieses Fenster hat keinen Schreibzugriff auf dieses Terminal",
		"Esta janela não tem acesso de escrita a este terminal",
		"此窗口没有此终端的写入权限",
		"このウィンドウには、このターミナルへの書き込み権限がありません",
	],
} satisfies Record<string, LocalizedMessage>;

/** A known hub code in words, for one that comes without the hub's own; null for another. */
export function transferCodeText(locale: string, code: string): string | null {
	return Object.hasOwn(remoteErrors, code)
		? message(locale, remoteErrors[code as keyof typeof remoteErrors])
		: null;
}

/** Classify known hub codes while keeping their diagnostic text intact. */
export function transferRemoteError(
	locale: string,
	code: string | null | undefined,
	detail: string,
): string {
	if (locale === "en-US" || !code || !Object.hasOwn(remoteErrors, code)) return detail;
	const summary = message(locale, remoteErrors[code as keyof typeof remoteErrors]);
	return detail === ""
		? summary
		: message(locale, transferErrorMessages.remoteError, { summary, detail });
}

export function transferItemError(
	locale: string,
	code: string | undefined,
	detail: string,
): string {
	switch (code) {
		case "NotFoundError":
		case "NotReadableError":
			return message(locale, transferErrorMessages.fileChanged);
		case "NO_PROGRESS":
			return message(locale, transferErrorMessages.noProgress);
		case "BAD_ANSWER":
			return message(locale, transferErrorMessages.badAcknowledgment);
		default:
			return transferRemoteError(locale, code, detail);
	}
}
