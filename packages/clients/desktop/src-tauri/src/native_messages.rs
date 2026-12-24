//! Lasterm-owned text in native Windows surfaces.

pub(super) const ENGLISH: &str = "en-US";
const LOCALES: [&str; 7] = [ENGLISH, "fr", "es", "de", "pt-BR", "ja", "zh-Hans"];

#[derive(Clone, Copy)]
pub(super) struct Message([&'static str; LOCALES.len()]);

impl Message {
    pub(super) fn text(self, locale: &str) -> &'static str {
        let index = LOCALES
            .iter()
            .position(|candidate| *candidate == locale)
            .unwrap_or(0);
        for value in [self.0[index], self.0[0]] {
            if !value.trim().is_empty() {
                return value;
            }
        }
        "Message unavailable"
    }

    pub(super) fn with(self, locale: &str, value: impl std::fmt::Display) -> String {
        self.text(locale).replace("{value}", &value.to_string())
    }

    pub(super) fn with_pair(
        self,
        locale: &str,
        first: impl std::fmt::Display,
        second: impl std::fmt::Display,
    ) -> String {
        let text = self.text(locale);
        let Some((before, rest)) = text.split_once("{value}") else {
            return text.to_owned();
        };
        let Some((between, after)) = rest.split_once("{value}") else {
            return format!("{before}{first}{rest}");
        };
        format!("{before}{first}{between}{second}{after}")
    }
}

macro_rules! messages {
    (@slots) => { 0 };
    (@slots $slots:literal) => { $slots };
    ($($(#[$attr:meta])* $name:ident $(($slots:literal))? => [$($translation:literal),+ $(,)?]),+ $(,)?) => {
        $($(#[$attr])* pub(super) const $name: Message = Message([$($translation),+]);)+
        #[cfg(test)]
        const CATALOGUE: &[(&str, Message, usize)] =
            &[$((stringify!($name), $name, messages!(@slots $($slots)?))),+];
    };
}

// Each message has English, French, Spanish, German, Brazilian Portuguese,
// Japanese and Simplified Chinese text in that order.
// The optional number is the required count of interpolation slots.
messages! {
    SHOW(1) => [
        "Show {value}", "Afficher {value}", "Mostrar {value}", "{value} anzeigen",
        "Mostrar {value}", "{value} を表示", "显示 {value}",
    ],
    QUIT => ["Quit", "Quitter", "Salir", "Beenden", "Sair", "終了", "退出"],
    CANCEL => ["Cancel", "Annuler", "Cancelar", "Abbrechen", "Cancelar", "キャンセル", "取消"],
    LATER => ["Later", "Plus tard", "Más tarde", "Später", "Mais tarde", "後で", "稍后"],
    QUIT_TITLE => [
        "Quit Lasterm", "Quitter Lasterm", "Salir de Lasterm", "Lasterm beenden",
        "Sair do Lasterm", "Lasterm を終了", "退出 Lasterm",
    ],
    RESTART_TITLE => [
        "Restart Lasterm", "Redémarrer Lasterm", "Reiniciar Lasterm", "Lasterm neu starten",
        "Reiniciar o Lasterm", "Lasterm を再起動", "重启 Lasterm",
    ],
    QUIT_ANYWAY => [
        "Quit anyway", "Quitter quand même", "Salir de todos modos", "Trotzdem beenden",
        "Sair mesmo assim", "そのまま終了", "仍然退出",
    ],
    QUIT_COMPLETELY => [
        "Quit completely", "Quitter complètement", "Salir por completo", "Vollständig beenden",
        "Sair completamente", "完全に終了", "完全退出",
    ],
    KEEP_RUNNING => [
        "Keep running", "Laisser en cours d’exécution", "Mantener en ejecución", "Weiterlaufen lassen",
        "Manter em execução", "実行を続ける", "继续运行",
    ],
    QUIT_CLOSE_QUESTION => [
        "Quit Lasterm completely?", "Quitter complètement Lasterm ?", "¿Salir de Lasterm por completo?",
        "Lasterm vollständig beenden?", "Sair completamente do Lasterm?",
        "Lasterm を完全に終了しますか？", "要完全退出 Lasterm 吗？",
    ],
    OTHER_CLIENTS_TITLE => [
        "Other Clients Connected", "Autres clients connectés", "Otros clientes conectados",
        "Andere Clients verbunden", "Outros clientes conectados", "他のクライアントが接続中", "其他客户端已连接",
    ],
    OTHER_CLIENT_ONE(1) => [
        "{value} other client is connected. Quit Lasterm anyway?",
        "{value} autre client est connecté. Quitter Lasterm quand même ?",
        "Hay {value} cliente más conectado. ¿Salir de Lasterm de todos modos?",
        "{value} weiterer Client ist verbunden. Lasterm trotzdem beenden?",
        "Há {value} outro cliente conectado. Sair do Lasterm mesmo assim?",
        "他に {value} 台のクライアントが接続しています。Lasterm を終了しますか？",
        "还有 {value} 个客户端已连接。仍要退出 Lasterm 吗？",
    ],
    OTHER_CLIENTS(1) => [
        "{value} other clients are connected. Quit Lasterm anyway?",
        "{value} autres clients sont connectés. Quitter Lasterm quand même ?",
        "Hay {value} clientes más conectados. ¿Salir de Lasterm de todos modos?",
        "{value} weitere Clients sind verbunden. Lasterm trotzdem beenden?",
        "Há {value} outros clientes conectados. Sair do Lasterm mesmo assim?",
        "他に {value} 台のクライアントが接続しています。Lasterm を終了しますか？",
        "还有 {value} 个客户端已连接。仍要退出 Lasterm 吗？",
    ],
    OTHER_CLIENTS_UNKNOWN => [
        "Other clients are connected (the hub did not provide a count). Quit Lasterm anyway?",
        "D’autres clients sont connectés (le hub n’en a pas indiqué le nombre). Quitter Lasterm quand même ?",
        "Hay otros clientes conectados (el hub no indicó cuántos). ¿Salir de Lasterm de todos modos?",
        "Andere Clients sind verbunden (der Hub hat keine Anzahl gemeldet). Lasterm trotzdem beenden?",
        "Há outros clientes conectados (o hub não informou a quantidade). Sair do Lasterm mesmo assim?",
        "他のクライアントが接続しています（ハブから台数の報告はありません）。Lasterm を終了しますか？",
        "还有其他客户端已连接（中心服务未提供数量）。仍要退出 Lasterm 吗？",
    ],
    STARTUP_FAILED => [
        "Lasterm cannot start", "Impossible de démarrer Lasterm", "No se puede iniciar Lasterm",
        "Lasterm kann nicht gestartet werden", "Não foi possível iniciar o Lasterm", "Lasterm を起動できません", "无法启动 Lasterm",
    ],
    STARTUP_INSTANCE_FAILED(1) => [
        "Lasterm could not start or open the running window. Details: {value}",
        "Impossible de démarrer Lasterm ou d’ouvrir la fenêtre existante. Détails : {value}",
        "No se pudo iniciar Lasterm ni abrir la ventana existente. Detalles: {value}",
        "Lasterm konnte weder gestartet noch das vorhandene Fenster geöffnet werden. Details: {value}",
        "Não foi possível iniciar o Lasterm nem abrir a janela existente. Detalhes: {value}",
        "Lasterm の起動または既存のウィンドウの表示ができませんでした。詳細: {value}",
        "无法启动 Lasterm 或打开现有窗口。详细信息：{value}",
    ],
    #[cfg(any(not(dev), test))]
    STARTUP_HUB_FAILED(1) => [
        "Lasterm could not connect to its local hub. Details: {value}",
        "Lasterm n’a pas pu se connecter à son hub local. Détails : {value}",
        "Lasterm no pudo conectarse a su hub local. Detalles: {value}",
        "Lasterm konnte keine Verbindung zum lokalen Hub herstellen. Details: {value}",
        "O Lasterm não pôde se conectar ao hub local. Detalhes: {value}",
        "Lasterm がローカルハブに接続できませんでした。詳細: {value}",
        "Lasterm 无法连接到本地中心服务。详细信息：{value}",
    ],
    STARTUP_WINDOW_FAILED(1) => [
        "Lasterm could not show its main window. Details: {value}",
        "Lasterm n’a pas pu afficher sa fenêtre principale. Détails : {value}",
        "Lasterm no pudo mostrar su ventana principal. Detalles: {value}",
        "Lasterm konnte sein Hauptfenster nicht anzeigen. Details: {value}",
        "O Lasterm não conseguiu exibir a janela principal. Detalhes: {value}",
        "Lasterm のメインウィンドウを表示できませんでした。詳細: {value}",
        "Lasterm 无法显示主窗口。详细信息：{value}",
    ],
    QUIT_FAILED => [
        "Quit Failed", "Échec de la fermeture", "Error al salir", "Beenden fehlgeschlagen",
        "Falha ao sair", "終了できませんでした", "退出失败",
    ],
    QUIT_FAILED_DETAILS(1) => [
        "Lasterm could not quit. Details: {value}", "Lasterm n’a pas pu se fermer. Détails : {value}",
        "Lasterm no pudo salir. Detalles: {value}", "Lasterm konnte nicht beendet werden. Details: {value}",
        "O Lasterm não pôde sair. Detalhes: {value}", "Lasterm を終了できませんでした。詳細: {value}",
        "Lasterm 无法退出。详细信息：{value}",
    ],
    CLOSE_PREFERENCE_FAILED(1) => [
        "Close preference could not be loaded: {value}", "Impossible de charger le réglage de fermeture : {value}",
        "No se pudo cargar la preferencia de cierre: {value}", "Die Einstellung zum Schließen konnte nicht geladen werden: {value}",
        "Não foi possível carregar a preferência de fechamento: {value}", "ウィンドウを閉じるときの設定を読み込めませんでした: {value}",
        "无法加载关闭设置：{value}",
    ],
    AGENT_STOP_UNCONFIRMED => [
        "Agent Stop Not Confirmed", "Arrêt de l’agent non confirmé", "Detención del agente sin confirmar",
        "Beenden des Agenten nicht bestätigt", "Encerramento do agente não confirmado", "エージェントの停止を確認できません", "未确认代理已停止",
    ],
    AGENT_STOP_UNCONFIRMED_DETAILS(1) => [
        "The hub shut down, but the local agent was not confirmed stopped: {value}",
        "Le hub s’est arrêté, mais l’arrêt de l’agent local n’a pas été confirmé : {value}",
        "El hub se cerró, pero no se confirmó la detención del agente local: {value}",
        "Der Hub wurde beendet. Das Beenden des lokalen Agenten konnte nicht bestätigt werden: {value}",
        "O hub foi encerrado, mas não houve confirmação de que o agente local parou: {value}",
        "ハブは終了しましたが、ローカルエージェントの停止は確認できませんでした: {value}",
        "中心服务已关闭，但未能确认本地代理已停止：{value}",
    ],
    QUIT_UNCONFIRMED => [
        "Quit Not Confirmed", "Fermeture non confirmée", "Salida sin confirmar", "Beenden nicht bestätigt",
        "Saída não confirmada", "終了を確認できません", "未确认已退出",
    ],
    QUIT_UNCONFIRMED_DETAILS(1) => [
        "Lasterm quits, but the hub was not confirmed stopped: {value}",
        "Lasterm se ferme, mais l’arrêt du hub n’a pas été confirmé : {value}",
        "Lasterm sale, pero no se confirmó la detención del hub: {value}",
        "Lasterm wird beendet. Das Beenden des Hubs konnte nicht bestätigt werden: {value}",
        "O Lasterm será fechado, mas não houve confirmação de que o hub parou: {value}",
        "Lasterm は終了しますが、ハブの停止は確認できませんでした: {value}",
        "Lasterm 将退出，但未能确认中心服务已停止：{value}",
    ],
    SAVE_DOWNLOAD => [
        "Save download", "Enregistrer le téléchargement", "Guardar descarga", "Download speichern",
        "Salvar download", "ダウンロードを保存", "保存下载",
    ],
    DOWNLOAD_REFUSED(1) => [
        "The hub refused the download ({value})", "Le hub a refusé le téléchargement ({value})",
        "El hub rechazó la descarga ({value})", "Der Hub hat den Download abgelehnt ({value})",
        "O hub recusou o download ({value})", "ハブがダウンロードを拒否しました（{value}）", "中心服务拒绝了下载（{value}）",
    ],
    DOWNLOAD_NO_REASON => [
        "no reason given", "aucune raison indiquée", "sin motivo indicado", "kein Grund angegeben",
        "sem motivo informado", "理由の提示なし", "未说明原因",
    ],
    DOWNLOAD_MISSING_LENGTH => [
        "The hub did not say how long the file is", "Le hub n’a pas indiqué la taille du fichier",
        "El hub no indicó el tamaño del archivo", "Der Hub hat die Dateigröße nicht angegeben",
        "O hub não informou o tamanho do arquivo", "ハブからファイルサイズが通知されませんでした", "中心服务未提供文件大小",
    ],
    DOWNLOAD_CREATE_FAILED(1) => [
        "The file could not be created: {value}", "Impossible de créer le fichier : {value}",
        "No se pudo crear el archivo: {value}", "Die Datei konnte nicht erstellt werden: {value}",
        "Não foi possível criar o arquivo: {value}", "ファイルを作成できませんでした: {value}", "无法创建文件：{value}",
    ],
    DOWNLOAD_STOPPED(1) => [
        "The download stopped: {value}", "Le téléchargement s’est interrompu : {value}",
        "La descarga se interrumpió: {value}", "Der Download wurde unterbrochen: {value}",
        "O download foi interrompido: {value}", "ダウンロードが中断されました: {value}", "下载已中断：{value}",
    ],
    DOWNLOAD_WRITE_FAILED(1) => [
        "The file could not be written: {value}", "Impossible d’écrire le fichier : {value}",
        "No se pudo escribir el archivo: {value}", "Die Datei konnte nicht geschrieben werden: {value}",
        "Não foi possível gravar o arquivo: {value}", "ファイルに書き込めませんでした: {value}", "无法写入文件：{value}",
    ],
    DOWNLOAD_ENDED_EARLY(2) => [
        "The download ended early: {value} of {value} bytes came",
        "Le téléchargement s’est interrompu : {value} octets reçus sur {value}",
        "La descarga terminó antes de tiempo: se recibieron {value} de {value} bytes",
        "Der Download endete vorzeitig: {value} von {value} Bytes empfangen",
        "O download terminou antes da hora: {value} de {value} bytes recebidos",
        "ダウンロードが途中で終了しました（受信 {value} バイト、合計 {value} バイト）", "下载提前结束：已接收 {value} 字节，共 {value} 字节",
    ],
    DOWNLOAD_KEPT_AS(2) => [
        "{value}; kept as {value}", "{value} ; fichier conservé sous le nom {value}",
        "{value}; el archivo se conservó como {value}", "{value}; Datei als {value} behalten",
        "{value}; arquivo mantido como {value}", "{value}。ファイルは {value} として残しました", "{value}；文件已保留为 {value}",
    ],
    DOWNLOAD_NOT_PLAIN_FILE(1) => [
        "{value} is not a plain file", "{value} n’est pas un fichier ordinaire",
        "{value} no es un archivo normal", "{value} ist keine reguläre Datei",
        "{value} não é um arquivo comum", "{value} は通常のファイルではありません", "{value} 不是普通文件",
    ],
    DOWNLOAD_TARGET_CHANGED(1) => [
        "{value} changed after the save dialog", "{value} a changé après la boîte de dialogue d’enregistrement",
        "{value} cambió después del diálogo de guardado", "{value} wurde nach dem Speicherdialog geändert",
        "{value} mudou depois da caixa de diálogo de salvamento", "保存ダイアログを閉じた後に {value} が変更されました", "关闭保存对话框后，{value} 发生了变化",
    ],
    DOWNLOAD_TARGET_APPEARED(1) => [
        "{value} appeared meanwhile", "{value} est apparu entre-temps",
        "{value} apareció mientras tanto", "{value} wurde in der Zwischenzeit angelegt",
        "{value} apareceu nesse meio-tempo", "途中で {value} が作成されました", "期间出现了 {value}",
    ],
    DOWNLOAD_PLACE_FAILED(2) => [
        "{value} could not be placed: {value}", "Impossible de mettre {value} à sa destination : {value}",
        "No se pudo colocar {value} en su destino: {value}", "{value} konnte nicht am Ziel abgelegt werden: {value}",
        "Não foi possível colocar {value} no destino: {value}", "{value} を保存先に配置できませんでした: {value}", "无法将 {value} 放到目标位置：{value}",
    ],
    DOWNLOAD_HUB_UNREACHABLE(1) => [
        "The hub could not be reached: {value}", "Impossible de joindre le hub : {value}",
        "No se pudo conectar con el hub: {value}", "Der Hub konnte nicht erreicht werden: {value}",
        "Não foi possível acessar o hub: {value}", "ハブに接続できませんでした: {value}", "无法连接到中心服务：{value}",
    ],
    DOWNLOAD_FOLDER_OPEN_FAILED(1) => [
        "The folder could not be opened: {value}", "Impossible d’ouvrir le dossier : {value}",
        "No se pudo abrir la carpeta: {value}", "Der Ordner konnte nicht geöffnet werden: {value}",
        "Não foi possível abrir a pasta: {value}", "フォルダーを開けませんでした: {value}", "无法打开文件夹：{value}",
    ],
    DOWNLOAD_FILE_CHANGED => [
        "The file changed while it was read", "Le fichier a changé pendant sa lecture",
        "El archivo cambió mientras se leía", "Die Datei wurde während des Lesens geändert",
        "O arquivo mudou durante a leitura", "読み取り中にファイルが変更されました", "读取期间文件发生了变化",
    ],
    DOWNLOAD_HOST_REMOVED => [
        "The host was removed from Lasterm", "L’hôte a été retiré de Lasterm",
        "El host se quitó de Lasterm", "Der Host wurde aus Lasterm entfernt",
        "O host foi removido do Lasterm", "ホストは Lasterm から削除されました", "该主机已从 Lasterm 中移除",
    ],
    DOWNLOAD_NO_ANSWER => [
        "The hub stopped sending the file", "Le hub a cessé d’envoyer le fichier",
        "El hub dejó de enviar el archivo", "Der Hub hat aufgehört, die Datei zu senden",
        "O hub parou de enviar o arquivo", "ハブがファイルの送信を停止しました", "中心服务停止发送该文件",
    ],
    DOWNLOAD_FOLDER_IS_LINK => [
        "Its folder is now a link, which Lasterm does not follow",
        "Son dossier est devenu un lien, que Lasterm ne suit pas",
        "Su carpeta ahora es un enlace, que Lasterm no sigue",
        "Der Ordner ist jetzt ein Link, dem Lasterm nicht folgt",
        "A pasta agora é um link, que o Lasterm não segue",
        "フォルダーがリンクに変わっています。Lasterm はリンクをたどりません", "其文件夹现在是一个链接，Lasterm 不会跟随链接",
    ],
    DOWNLOAD_FOLDER_MISSING => [
        "The destination folder is not there", "Le dossier de destination est introuvable",
        "No se encuentra la carpeta de destino", "Der Zielordner ist nicht vorhanden",
        "A pasta de destino não foi encontrada", "保存先のフォルダーが見つかりません", "找不到目标文件夹",
    ],
    DOWNLOAD_NOT_RECORDED(1) => [
        "Lasterm could not write the record of this download: {value}",
        "Lasterm n’a pas pu écrire le suivi de ce téléchargement : {value}",
        "Lasterm no pudo guardar el registro de esta descarga: {value}",
        "Lasterm konnte den Stand dieses Downloads nicht speichern: {value}",
        "O Lasterm não conseguiu gravar o registro deste download: {value}",
        "Lasterm はこのダウンロードの記録を書き込めませんでした: {value}", "Lasterm 无法写入此下载的记录：{value}",
    ],
    STORE_OPEN_FAILED => [
        "The Microsoft Store could not be opened.", "Impossible d’ouvrir le Microsoft Store.",
        "No se pudo abrir Microsoft Store.", "Der Microsoft Store konnte nicht geöffnet werden.",
        "Não foi possível abrir a Microsoft Store.", "Microsoft Store を開けませんでした。", "无法打开 Microsoft Store。",
    ],
    STORE_LOAD_ERROR => [
        "The update preference could not be loaded", "Impossible de charger le réglage de mise à jour",
        "No se pudo cargar la preferencia de actualización", "Die Update-Einstellung konnte nicht geladen werden",
        "Não foi possível carregar a preferência de atualização", "更新設定を読み込めませんでした", "无法加载更新偏好设置",
    ],
    STORE_CHOOSE_MODE => [
        "The update preference could not be loaded. Choose a mode under Settings › Desktop › Updates.",
        "Impossible de charger le réglage de mise à jour. Sélectionnez un mode dans Paramètres › Application de bureau › Mises à jour.",
        "No se pudo cargar la preferencia de actualización. Elige un modo en Configuración › Aplicación de escritorio › Actualizaciones.",
        "Die Update-Einstellung konnte nicht geladen werden. Wählen Sie unter Einstellungen › Desktop-App › Updates einen Modus aus.",
        "Não foi possível carregar a preferência de atualização. Escolha um modo em Configurações › Aplicativo de desktop › Atualizações.",
        "更新設定を読み込めませんでした。設定 › デスクトップ › 更新でモードを選んでください。", "无法加载更新偏好设置。请在“设置 › 桌面应用 › 更新”中选择模式。",
    ],
    STORE_NO_ANSWER => [
        "The Microsoft Store did not answer", "Le Microsoft Store n’a pas répondu",
        "Microsoft Store no respondió", "Der Microsoft Store hat nicht geantwortet",
        "A Microsoft Store não respondeu", "Microsoft Store が応答しませんでした", "Microsoft Store 未响应",
    ],
    STORE_UNAVAILABLE => [
        "The Microsoft Store is not available on this computer right now",
        "Le Microsoft Store est actuellement indisponible sur cet ordinateur",
        "Microsoft Store no está disponible en este equipo en este momento",
        "Der Microsoft Store ist auf diesem Computer zurzeit nicht verfügbar",
        "A Microsoft Store não está disponível neste computador no momento",
        "このコンピューターでは現在 Microsoft Store を利用できません", "此计算机当前无法使用 Microsoft Store",
    ],
    STORE_CHECK_FAILED(1) => [
        "The Microsoft Store could not answer ({value})", "Le Microsoft Store n’a pas pu répondre ({value})",
        "Microsoft Store no pudo responder ({value})", "Der Microsoft Store konnte nicht antworten ({value})",
        "A Microsoft Store não conseguiu responder ({value})", "Microsoft Store が応答できませんでした（{value}）", "Microsoft Store 无法响应（{value}）",
    ],
    STORE_MANIFEST_FAILED => [
        "The published Store version could not be verified", "Impossible de vérifier la version publiée sur le Store",
        "No se pudo verificar la versión publicada en Microsoft Store", "Die im Store veröffentlichte Version konnte nicht geprüft werden",
        "Não foi possível verificar a versão publicada na Microsoft Store", "ストアで公開されたバージョンを確認できませんでした", "无法验证商店已发布的版本",
    ],
    SELECT_AGENT_BINARY => [
        "Select agent binary", "Sélectionner le binaire de l’agent", "Seleccionar el binario del agente", "Agentenprogramm auswählen",
        "Selecionar o binário do agente", "エージェントの実行ファイルを選択", "选择代理程序",
    ],
    SELECT_MANIFEST => [
        "Select SHA256SUMS manifest", "Sélectionner le manifeste SHA256SUMS", "Seleccionar el manifiesto SHA256SUMS",
        "SHA256SUMS-Manifest auswählen", "Selecionar o manifesto SHA256SUMS", "SHA256SUMS マニフェストを選択", "选择 SHA256SUMS 清单",
    ],
    MANIFEST_FILTER => [
        "SHA256SUMS manifests", "Manifestes SHA256SUMS", "Manifiestos SHA256SUMS", "SHA256SUMS-Manifeste",
        "Manifestos SHA256SUMS", "SHA256SUMS マニフェスト", "SHA256SUMS 清单",
    ],
    ALL_FILES => [
        "All files", "Tous les fichiers", "Todos los archivos", "Alle Dateien", "Todos os arquivos", "すべてのファイル", "所有文件",
    ],
    CANCEL_PENDING_QUIT => [
        "Cancel quit when finished", "Annuler la fermeture à la fin", "Cancelar la salida al finalizar",
        "Geplantes Beenden abbrechen", "Cancelar saída ao concluir", "完了後の終了を取り消す", "取消完成后退出",
    ],
    CANCEL_PENDING_RESTART => [
        "Cancel restart when finished", "Annuler le redémarrage à la fin", "Cancelar el reinicio al finalizar",
        "Geplanten Neustart abbrechen", "Cancelar reinício ao concluir", "完了後の再起動を取り消す", "取消完成后重启",
    ],
    QUIT_RESUME_LATER => [
        "Quit and resume later", "Quitter et reprendre plus tard", "Salir y reanudar más tarde", "Beenden und später fortsetzen",
        "Sair e retomar mais tarde", "終了して後で再開", "退出并稍后继续",
    ],
    QUIT_WHEN_FINISHED => [
        "Quit when finished", "Quitter à la fin", "Salir al finalizar", "Nach Abschluss beenden",
        "Sair ao concluir", "完了後に終了", "完成后退出",
    ],
    RESTART_RESUME_LATER => [
        "Restart and resume later", "Redémarrer et reprendre plus tard", "Reiniciar y reanudar más tarde", "Neu starten und später fortsetzen",
        "Reiniciar e retomar mais tarde", "再起動して後で再開", "重启并稍后继续",
    ],
    RESTART_WHEN_FINISHED => [
        "Restart when finished", "Redémarrer à la fin", "Reiniciar al finalizar", "Nach Abschluss neu starten",
        "Reiniciar ao concluir", "完了後に再起動", "完成后重启",
    ],
    UPLOAD_COUNT_ONE(1) => [
        "{value} upload", "{value} envoi", "{value} subida", "{value} Upload",
        "{value} envio", "アップロード {value} 件", "{value} 项上传",
    ],
    UPLOAD_COUNT_MANY(1) => [
        "{value} uploads", "{value} envois", "{value} subidas", "{value} Uploads",
        "{value} envios", "アップロード {value} 件", "{value} 项上传",
    ],
    TRAY_QUIT_ONE(1) => [
        "quits when {value} upload finishes", "fermeture après {value} envoi", "sale al terminar {value} subida",
        "beendet nach {value} Upload", "sai após {value} envio", "アップロード {value} 件の完了後に終了", "{value} 项上传完成后退出",
    ],
    TRAY_QUIT_MANY(1) => [
        "quits when {value} uploads finish", "fermeture après {value} envois", "sale al terminar {value} subidas",
        "beendet nach {value} Uploads", "sai após {value} envios", "アップロード {value} 件の完了後に終了", "{value} 项上传完成后退出",
    ],
    TRAY_RESTART_ONE(1) => [
        "restarts when {value} upload finishes", "redémarrage après {value} envoi", "se reinicia al terminar {value} subida",
        "Neustart nach {value} Upload", "reinicia após {value} envio", "アップロード {value} 件の完了後に再起動", "{value} 项上传完成后重启",
    ],
    TRAY_RESTART_MANY(1) => [
        "restarts when {value} uploads finish", "redémarrage après {value} envois", "se reinicia al terminar {value} subidas",
        "Neustart nach {value} Uploads", "reinicia após {value} envios", "アップロード {value} 件の完了後に再起動", "{value} 项上传完成后重启",
    ],
    TRAY_PERCENT(1) => ["{value} %", "{value} %", "{value} %", "{value} %", "{value}%", "{value}%", "{value}%"],
    TRAY_WAITING_ONE(1) => [
        "{value} waiting for an answer", "{value} en attente de réponse", "{value} pendiente de respuesta",
        "{value} wartet auf Antwort", "{value} aguardando resposta", "{value} 件の応答待ち", "{value} 项等待确认",
    ],
    TRAY_WAITING_MANY(1) => [
        "{value} waiting for an answer", "{value} en attente de réponse", "{value} pendientes de respuesta",
        "{value} warten auf Antwort", "{value} aguardando resposta", "{value} 件の応答待ち", "{value} 项等待确认",
    ],
    TRAY_FAILED(1) => [
        "{value} failed", "{value} en échec", "{value} con error", "{value} fehlgeschlagen",
        "{value} com falha", "{value} 件失敗", "{value} 项失败",
    ],
    QUIT_UPLOAD_ONE(1) => [
        "{value} upload in progress.\n\nQuit now and resume it at the next start, or keep Lasterm running hidden and quit once it ends.",
        "{value} envoi en cours.\n\nQuittez maintenant et reprenez-le au prochain démarrage, ou laissez Lasterm tourner en arrière-plan pour qu’il se ferme à la fin de l’envoi.",
        "{value} subida en curso.\n\nSal ahora y reanúdala la próxima vez que abras Lasterm, o deja Lasterm en segundo plano para que se cierre cuando termine.",
        "{value} Upload läuft.\n\nBeenden Sie Lasterm jetzt und setzen Sie den Upload beim nächsten Start fort. Oder lassen Sie Lasterm im Hintergrund laufen, bis der Upload endet.",
        "{value} envio em andamento.\n\nSaia agora e retome o envio na próxima vez que abrir o Lasterm, ou mantenha o Lasterm em segundo plano para que ele feche ao concluir.",
        "{value} 件のアップロードが進行中です。\n\n今すぐ終了して次回起動時に再開するか、Lasterm をバックグラウンドで実行し、完了後に終了します。",
        "有 {value} 项上传正在进行。\n\n立即退出并在下次启动时继续，或让 Lasterm 在后台运行，上传完成后退出。",
    ],
    QUIT_UPLOAD_MANY(1) => [
        "{value} uploads in progress.\n\nQuit now and resume them at the next start, or keep Lasterm running hidden and quit once they end.",
        "{value} envois en cours.\n\nQuittez maintenant et reprenez-les au prochain démarrage, ou laissez Lasterm tourner en arrière-plan pour qu’il se ferme à la fin des envois.",
        "{value} subidas en curso.\n\nSal ahora y reanúdalas la próxima vez que abras Lasterm, o deja Lasterm en segundo plano para que se cierre cuando terminen.",
        "{value} Uploads laufen.\n\nBeenden Sie Lasterm jetzt und setzen Sie die Uploads beim nächsten Start fort. Oder lassen Sie Lasterm im Hintergrund laufen, bis die Uploads enden.",
        "{value} envios em andamento.\n\nSaia agora e retome os envios na próxima vez que abrir o Lasterm, ou mantenha o Lasterm em segundo plano para que ele feche ao concluir.",
        "{value} 件のアップロードが進行中です。\n\n今すぐ終了して次回起動時に再開するか、Lasterm をバックグラウンドで実行し、すべて完了してから終了します。",
        "有 {value} 项上传正在进行。\n\n立即退出并在下次启动时继续，或让 Lasterm 在后台运行，所有上传完成后退出。",
    ],
    RESTART_UPLOAD_ONE(1) => [
        "{value} upload in progress.\n\nRestart now and resume it after the restart, or restart once it ends.",
        "{value} envoi en cours.\n\nRedémarrez maintenant puis reprenez l’envoi, ou redémarrez à la fin de l’envoi.",
        "{value} subida en curso.\n\nReinicia ahora y reanuda la subida después, o reinicia cuando termine.",
        "{value} Upload läuft.\n\nStarten Sie jetzt neu und setzen Sie den Upload danach fort. Oder starten Sie erst neu, wenn der Upload endet.",
        "{value} envio em andamento.\n\nReinicie agora e retome o envio depois ou reinicie quando ele terminar.",
        "{value} 件のアップロードが進行中です。\n\n今すぐ再起動してから再開するか、アップロードが完了してから再起動します。",
        "有 {value} 项上传正在进行。\n\n立即重启并在重启后继续，或等上传完成后再重启。",
    ],
    RESTART_UPLOAD_MANY(1) => [
        "{value} uploads in progress.\n\nRestart now and resume them after the restart, or restart once they end.",
        "{value} envois en cours.\n\nRedémarrez maintenant puis reprenez les envois, ou redémarrez à la fin des envois.",
        "{value} subidas en curso.\n\nReinicia ahora y reanuda las subidas después, o reinicia cuando terminen.",
        "{value} Uploads laufen.\n\nStarten Sie jetzt neu und setzen Sie die Uploads danach fort. Oder starten Sie erst neu, wenn die Uploads enden.",
        "{value} envios em andamento.\n\nReinicie agora e retome os envios depois ou reinicie quando eles terminarem.",
        "{value} 件のアップロードが進行中です。\n\n今すぐ再起動してから再開するか、すべてのアップロードが完了してから再起動します。",
        "有 {value} 项上传正在进行。\n\n立即重启并在重启后继续，或等所有上传完成后再重启。",
    ],
    DOWNLOAD_COUNT_ONE(1) => [
        "{value} download", "{value} téléchargement", "{value} descarga", "{value} Download",
        "{value} download", "ダウンロード {value} 件", "{value} 项下载",
    ],
    DOWNLOAD_COUNT_MANY(1) => [
        "{value} downloads", "{value} téléchargements", "{value} descargas", "{value} Downloads",
        "{value} downloads", "ダウンロード {value} 件", "{value} 项下载",
    ],
    TWO_TRANSFERS(2) => [
        "{value} and {value}", "{value} et {value}", "{value} y {value}", "{value} und {value}",
        "{value} e {value}", "{value}と{value}", "{value}和{value}",
    ],
    TRAY_QUIT_AFTER(1) => [
        "quits after {value}", "fermeture après {value}", "sale tras {value}", "beendet nach {value}",
        "sai após {value}", "{value}の完了後に終了", "{value}结束后退出",
    ],
    TRAY_RESTART_AFTER(1) => [
        "restarts after {value}", "redémarrage après {value}", "se reinicia tras {value}", "Neustart nach {value}",
        "reinicia após {value}", "{value}の完了後に再起動", "{value}结束后重启",
    ],
    TRAY_WAITING(1) => [
        "{value} waiting", "{value} en attente", "{value} en espera", "{value} wartend",
        "{value} em espera", "{value} 件待機中", "{value} 项等待中",
    ],
    QUIT_TRANSFERS(1) => [
        "In progress: {value}.\n\nQuit now and resume at the next start, or keep Lasterm running hidden and quit once everything ends.",
        "En cours : {value}.\n\nQuittez maintenant et reprenez au prochain démarrage, ou laissez Lasterm tourner en arrière-plan pour qu’il se ferme quand tout sera terminé.",
        "En curso: {value}.\n\nSal ahora y reanuda la próxima vez que abras Lasterm, o deja Lasterm en segundo plano para que se cierre cuando todo termine.",
        "In Bearbeitung: {value}.\n\nBeenden Sie Lasterm jetzt und setzen Sie beim nächsten Start fort. Oder lassen Sie Lasterm im Hintergrund laufen, bis alles abgeschlossen ist.",
        "Em andamento: {value}.\n\nSaia agora e retome na próxima vez que abrir o Lasterm, ou mantenha o Lasterm em segundo plano para que ele feche quando tudo terminar.",
        "進行中: {value}\n\n今すぐ終了して次回起動時に再開するか、Lasterm をバックグラウンドで実行し、すべて完了してから終了します。",
        "正在进行：{value}。\n\n立即退出并在下次启动时继续，或让 Lasterm 在后台运行，全部结束后退出。",
    ],
    RESTART_TRANSFERS(1) => [
        "In progress: {value}.\n\nRestart now and resume after the restart, or restart once everything ends.",
        "En cours : {value}.\n\nRedémarrez maintenant puis reprenez, ou redémarrez quand tout sera terminé.",
        "En curso: {value}.\n\nReinicia ahora y reanuda después, o reinicia cuando todo termine.",
        "In Bearbeitung: {value}.\n\nStarten Sie jetzt neu und setzen Sie danach fort. Oder starten Sie erst neu, wenn alles abgeschlossen ist.",
        "Em andamento: {value}.\n\nReinicie agora e retome depois, ou reinicie quando tudo terminar.",
        "進行中: {value}\n\n今すぐ再起動してから再開するか、すべて完了してから再起動します。",
        "正在进行：{value}。\n\n立即重启并在重启后继续，或等全部结束后再重启。",
    ],
    DOWNLOAD_PROGRESS_AT_RISK => [
        "Lasterm cannot save the state of the downloads now: their last progress may be lost.",
        "Lasterm ne peut pas enregistrer l’état des téléchargements pour l’instant : leur dernière progression peut être perdue.",
        "Lasterm no puede guardar ahora el estado de las descargas: su último progreso puede perderse.",
        "Lasterm kann den Stand der Downloads gerade nicht speichern: Ihr letzter Fortschritt kann verloren gehen.",
        "O Lasterm não consegue salvar o estado dos downloads agora: o último progresso pode ser perdido.",
        "現在、ダウンロードの状態を保存できません。直前の進行状況が失われる可能性があります。",
        "Lasterm 目前无法保存下载状态：最近的进度可能会丢失。",
    ],
    WAITING_NOTICE_TRANSFERS(1) => [
        "Transfers waiting for your answer or for their host: {value}. Lasterm will quit once everything in progress ends.",
        "Transferts en attente de votre réponse ou de leur hôte : {value}. Lasterm se fermera quand tout ce qui est en cours sera terminé.",
        "Transferencias a la espera de tu respuesta o de su host: {value}. Lasterm se cerrará cuando termine todo lo que está en curso.",
        "Übertragungen, die auf Ihre Antwort oder ihren Host warten: {value}. Lasterm wird beendet, sobald alles abgeschlossen ist.",
        "Transferências aguardando sua resposta ou o host: {value}. O Lasterm será fechado quando tudo o que está em andamento terminar.",
        "応答またはホストを待っている転送: {value} 件。進行中のものがすべて完了すると Lasterm が終了します。",
        "正在等待您确认或等待主机的传输：{value} 项。所有正在进行的传输结束后，Lasterm 将退出。",
    ],
    WAITING_NOTICE_ONE => [
        "An upload is waiting for your answer. Lasterm will quit once it is answered and any other uploads end.",
        "Un envoi attend votre réponse. Lasterm se fermera une fois que vous aurez répondu et que tous les autres envois éventuels seront terminés.",
        "Una subida está esperando tu respuesta. Lasterm se cerrará cuando respondas y terminen las demás subidas, si las hay.",
        "Ein Upload wartet auf Ihre Antwort. Lasterm wird beendet, sobald Sie geantwortet haben und alle weiteren Uploads abgeschlossen sind.",
        "Um envio aguarda sua resposta. O Lasterm será fechado após sua resposta e a conclusão de outros envios, se houver.",
        "アップロードが 1 件、応答を待っています。応答し、他のアップロードもすべて完了すると Lasterm が終了します。",
        "有一项上传正在等待您确认。确认后，Lasterm 将在其余上传全部结束时退出。",
    ],
    WAITING_NOTICE_MANY(1) => [
        "{value} uploads are waiting for your answer. Lasterm will quit once they are answered and any other uploads end.",
        "{value} envois attendent votre réponse. Lasterm se fermera une fois que vous aurez répondu et que tous les autres envois éventuels seront terminés.",
        "{value} subidas están esperando tu respuesta. Lasterm se cerrará cuando respondas y terminen las demás subidas, si las hay.",
        "{value} Uploads warten auf Ihre Antwort. Lasterm wird beendet, sobald Sie geantwortet haben und alle weiteren Uploads abgeschlossen sind.",
        "{value} envios aguardam sua resposta. O Lasterm será fechado após suas respostas e a conclusão de outros envios, se houver.",
        "アップロードが {value} 件、応答を待っています。すべて応答し、他のアップロードも完了すると Lasterm が終了します。",
        "有 {value} 项上传正在等待您确认。全部确认后，Lasterm 将在其余上传全部结束时退出。",
    ],
}

pub(super) fn distinct(labels: &[&str]) -> bool {
    labels.iter().enumerate().all(|(index, label)| {
        !label.trim().is_empty()
            && !labels[..index]
                .iter()
                .any(|other| other.trim() == label.trim())
    })
}

pub(super) fn consent_labels<const N: usize>(
    locale: &str,
    actions: [Message; N],
) -> [&'static str; N] {
    let labels = actions.map(|action| action.text(locale));
    if distinct(&labels) {
        labels
    } else {
        actions.map(|action| action.text(ENGLISH))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_native_catalogue_has_every_shipped_language_and_preserves_placeholders() {
        let inventory: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../shared/src/display-languages.json"
        ))
        .unwrap();
        let locales = inventory.as_array().unwrap();
        let mut inventory_locales = locales
            .iter()
            .map(|entry| entry["locale"].as_str().unwrap())
            .collect::<Vec<_>>();
        inventory_locales.sort_unstable();
        let mut native_locales = LOCALES;
        native_locales.sort_unstable();
        assert_eq!(inventory_locales, native_locales);
        for locale in LOCALES {
            assert!(
                lasterm_explorer_command::rule::title_for_locale(locale)
                    .is_some_and(|text| !text.trim().is_empty()),
                "{locale} has no Explorer menu title",
            );
        }
        for &(key, message, slots) in CATALOGUE {
            for (locale, value) in LOCALES.iter().zip(message.0) {
                assert!(!value.trim().is_empty(), "{locale}/{key}");
                assert_eq!(value.matches("{value}").count(), slots, "{locale}/{key}");
            }
        }
    }

    #[test]
    fn all_shipped_consent_buttons_are_distinct_before_runtime_fallback() {
        for locale in LOCALES {
            for buttons in [
                [QUIT_RESUME_LATER, QUIT_WHEN_FINISHED, CANCEL],
                [RESTART_RESUME_LATER, RESTART_WHEN_FINISHED, CANCEL],
            ] {
                assert!(
                    distinct(&buttons.map(|button| button.text(locale))),
                    "{locale}"
                );
            }
            for buttons in [[QUIT_ANYWAY, CANCEL], [QUIT_COMPLETELY, KEEP_RUNNING]] {
                assert!(
                    distinct(&buttons.map(|button| button.text(locale))),
                    "{locale}"
                );
            }
        }
    }

    #[test]
    fn an_ambiguous_prompt_falls_back_to_known_english_actions() {
        let duplicated = Message(["Cancel", "Quitter quand même", "", "", "", "", ""]);
        assert_eq!(
            consent_labels("fr", [QUIT_ANYWAY, duplicated]),
            ["Quit anyway", "Cancel"],
        );
    }
}
