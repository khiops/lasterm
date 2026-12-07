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
}

macro_rules! messages {
    ($($name:ident => [$($translation:literal),+ $(,)?]),+ $(,)?) => {
        $(pub(super) const $name: Message = Message([$($translation),+]);)+
        #[cfg(test)]
        const CATALOGUE: &[(&str, Message)] = &[$((stringify!($name), $name)),+];
    };
}

// Each message has English, French, Spanish, German, Brazilian Portuguese,
// Japanese and Simplified Chinese text in that order.
messages! {
    SHOW => [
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
    OTHER_CLIENT_ONE => [
        "{value} other client is connected. Quit Lasterm anyway?",
        "{value} autre client est connecté. Quitter Lasterm quand même ?",
        "Hay {value} cliente más conectado. ¿Salir de Lasterm de todos modos?",
        "{value} weiterer Client ist verbunden. Lasterm trotzdem beenden?",
        "Há {value} outro cliente conectado. Sair do Lasterm mesmo assim?",
        "他に {value} 台のクライアントが接続しています。Lasterm を終了しますか？",
        "还有 {value} 个客户端已连接。仍要退出 Lasterm 吗？",
    ],
    OTHER_CLIENTS => [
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
    STARTUP_INSTANCE_FAILED => [
        "Lasterm could not start or open the running window. Details: {value}",
        "Impossible de démarrer Lasterm ou d’ouvrir la fenêtre existante. Détails : {value}",
        "No se pudo iniciar Lasterm ni abrir la ventana existente. Detalles: {value}",
        "Lasterm konnte weder gestartet noch das vorhandene Fenster geöffnet werden. Details: {value}",
        "Não foi possível iniciar o Lasterm nem abrir a janela existente. Detalhes: {value}",
        "Lasterm の起動または既存のウィンドウの表示ができませんでした。詳細: {value}",
        "无法启动 Lasterm 或打开现有窗口。详细信息：{value}",
    ],
    STARTUP_HUB_FAILED => [
        "Lasterm could not connect to its local hub. Details: {value}",
        "Lasterm n’a pas pu se connecter à son hub local. Détails : {value}",
        "Lasterm no pudo conectarse a su hub local. Detalles: {value}",
        "Lasterm konnte keine Verbindung zum lokalen Hub herstellen. Details: {value}",
        "O Lasterm não pôde se conectar ao hub local. Detalhes: {value}",
        "Lasterm がローカルハブに接続できませんでした。詳細: {value}",
        "Lasterm 无法连接到本地中心服务。详细信息：{value}",
    ],
    STARTUP_WINDOW_FAILED => [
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
    QUIT_FAILED_DETAILS => [
        "Lasterm could not quit. Details: {value}", "Lasterm n’a pas pu se fermer. Détails : {value}",
        "Lasterm no pudo salir. Detalles: {value}", "Lasterm konnte nicht beendet werden. Details: {value}",
        "O Lasterm não pôde sair. Detalhes: {value}", "Lasterm を終了できませんでした。詳細: {value}",
        "Lasterm 无法退出。详细信息：{value}",
    ],
    CLOSE_PREFERENCE_FAILED => [
        "Close preference could not be loaded: {value}", "Impossible de charger le réglage de fermeture : {value}",
        "No se pudo cargar la preferencia de cierre: {value}", "Die Einstellung zum Schließen konnte nicht geladen werden: {value}",
        "Não foi possível carregar a preferência de fechamento: {value}", "ウィンドウを閉じるときの設定を読み込めませんでした: {value}",
        "无法加载关闭设置：{value}",
    ],
    AGENT_STOP_UNCONFIRMED => [
        "Agent Stop Not Confirmed", "Arrêt de l’agent non confirmé", "Detención del agente sin confirmar",
        "Beenden des Agenten nicht bestätigt", "Encerramento do agente não confirmado", "エージェントの停止を確認できません", "未确认代理已停止",
    ],
    AGENT_STOP_UNCONFIRMED_DETAILS => [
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
    QUIT_UNCONFIRMED_DETAILS => [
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
    UPLOAD_COUNT_ONE => [
        "{value} upload", "{value} envoi", "{value} subida", "{value} Upload",
        "{value} envio", "アップロード {value} 件", "{value} 项上传",
    ],
    UPLOAD_COUNT_MANY => [
        "{value} uploads", "{value} envois", "{value} subidas", "{value} Uploads",
        "{value} envios", "アップロード {value} 件", "{value} 项上传",
    ],
    TRAY_QUIT_ONE => [
        "quits when {value} upload finishes", "fermeture après {value} envoi", "sale al terminar {value} subida",
        "beendet nach {value} Upload", "sai após {value} envio", "アップロード {value} 件の完了後に終了", "{value} 项上传完成后退出",
    ],
    TRAY_QUIT_MANY => [
        "quits when {value} uploads finish", "fermeture après {value} envois", "sale al terminar {value} subidas",
        "beendet nach {value} Uploads", "sai após {value} envios", "アップロード {value} 件の完了後に終了", "{value} 项上传完成后退出",
    ],
    TRAY_RESTART_ONE => [
        "restarts when {value} upload finishes", "redémarrage après {value} envoi", "se reinicia al terminar {value} subida",
        "Neustart nach {value} Upload", "reinicia após {value} envio", "アップロード {value} 件の完了後に再起動", "{value} 项上传完成后重启",
    ],
    TRAY_RESTART_MANY => [
        "restarts when {value} uploads finish", "redémarrage après {value} envois", "se reinicia al terminar {value} subidas",
        "Neustart nach {value} Uploads", "reinicia após {value} envios", "アップロード {value} 件の完了後に再起動", "{value} 项上传完成后重启",
    ],
    TRAY_PERCENT => ["{value} %", "{value} %", "{value} %", "{value} %", "{value}%", "{value}%", "{value}%"],
    TRAY_WAITING_ONE => [
        "{value} waiting for an answer", "{value} en attente de réponse", "{value} pendiente de respuesta",
        "{value} wartet auf Antwort", "{value} aguardando resposta", "{value} 件の応答待ち", "{value} 项等待确认",
    ],
    TRAY_WAITING_MANY => [
        "{value} waiting for an answer", "{value} en attente de réponse", "{value} pendientes de respuesta",
        "{value} warten auf Antwort", "{value} aguardando resposta", "{value} 件の応答待ち", "{value} 项等待确认",
    ],
    TRAY_FAILED => [
        "{value} failed", "{value} en échec", "{value} con error", "{value} fehlgeschlagen",
        "{value} com falha", "{value} 件失敗", "{value} 项失败",
    ],
    QUIT_UPLOAD_ONE => [
        "{value} upload in progress.\n\nQuit now and resume it at the next start, or keep Lasterm running hidden and quit once it ends.",
        "{value} envoi en cours.\n\nQuittez maintenant et reprenez-le au prochain démarrage, ou laissez Lasterm tourner en arrière-plan pour qu’il se ferme à la fin de l’envoi.",
        "{value} subida en curso.\n\nSal ahora y reanúdala la próxima vez que abras Lasterm, o deja Lasterm en segundo plano para que se cierre cuando termine.",
        "{value} Upload läuft.\n\nBeenden Sie Lasterm jetzt und setzen Sie den Upload beim nächsten Start fort. Oder lassen Sie Lasterm im Hintergrund laufen, bis der Upload endet.",
        "{value} envio em andamento.\n\nSaia agora e retome o envio na próxima vez que abrir o Lasterm, ou mantenha o Lasterm em segundo plano para que ele feche ao concluir.",
        "{value} 件のアップロードが進行中です。\n\n今すぐ終了して次回起動時に再開するか、Lasterm をバックグラウンドで実行し、完了後に終了します。",
        "有 {value} 项上传正在进行。\n\n立即退出并在下次启动时继续，或让 Lasterm 在后台运行，上传完成后退出。",
    ],
    QUIT_UPLOAD_MANY => [
        "{value} uploads in progress.\n\nQuit now and resume them at the next start, or keep Lasterm running hidden and quit once they end.",
        "{value} envois en cours.\n\nQuittez maintenant et reprenez-les au prochain démarrage, ou laissez Lasterm tourner en arrière-plan pour qu’il se ferme à la fin des envois.",
        "{value} subidas en curso.\n\nSal ahora y reanúdalas la próxima vez que abras Lasterm, o deja Lasterm en segundo plano para que se cierre cuando terminen.",
        "{value} Uploads laufen.\n\nBeenden Sie Lasterm jetzt und setzen Sie die Uploads beim nächsten Start fort. Oder lassen Sie Lasterm im Hintergrund laufen, bis die Uploads enden.",
        "{value} envios em andamento.\n\nSaia agora e retome os envios na próxima vez que abrir o Lasterm, ou mantenha o Lasterm em segundo plano para que ele feche ao concluir.",
        "{value} 件のアップロードが進行中です。\n\n今すぐ終了して次回起動時に再開するか、Lasterm をバックグラウンドで実行し、すべて完了してから終了します。",
        "有 {value} 项上传正在进行。\n\n立即退出并在下次启动时继续，或让 Lasterm 在后台运行，所有上传完成后退出。",
    ],
    RESTART_UPLOAD_ONE => [
        "{value} upload in progress.\n\nRestart now and resume it after the restart, or restart once it ends.",
        "{value} envoi en cours.\n\nRedémarrez maintenant puis reprenez l’envoi, ou redémarrez à la fin de l’envoi.",
        "{value} subida en curso.\n\nReinicia ahora y reanuda la subida después, o reinicia cuando termine.",
        "{value} Upload läuft.\n\nStarten Sie jetzt neu und setzen Sie den Upload danach fort. Oder starten Sie erst neu, wenn der Upload endet.",
        "{value} envio em andamento.\n\nReinicie agora e retome o envio depois ou reinicie quando ele terminar.",
        "{value} 件のアップロードが進行中です。\n\n今すぐ再起動してから再開するか、アップロードが完了してから再起動します。",
        "有 {value} 项上传正在进行。\n\n立即重启并在重启后继续，或等上传完成后再重启。",
    ],
    RESTART_UPLOAD_MANY => [
        "{value} uploads in progress.\n\nRestart now and resume them after the restart, or restart once they end.",
        "{value} envois en cours.\n\nRedémarrez maintenant puis reprenez les envois, ou redémarrez à la fin des envois.",
        "{value} subidas en curso.\n\nReinicia ahora y reanuda las subidas después, o reinicia cuando terminen.",
        "{value} Uploads laufen.\n\nStarten Sie jetzt neu und setzen Sie die Uploads danach fort. Oder starten Sie erst neu, wenn die Uploads enden.",
        "{value} envios em andamento.\n\nReinicie agora e retome os envios depois ou reinicie quando eles terminarem.",
        "{value} 件のアップロードが進行中です。\n\n今すぐ再起動してから再開するか、すべてのアップロードが完了してから再起動します。",
        "有 {value} 项上传正在进行。\n\n立即重启并在重启后继续，或等所有上传完成后再重启。",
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
    WAITING_NOTICE_MANY => [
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
        for (key, message) in CATALOGUE {
            for (locale, value) in LOCALES.iter().zip(message.0) {
                assert!(!value.trim().is_empty(), "{locale}/{key}");
                assert_eq!(
                    value.matches("{value}").count(),
                    message.0[0].matches("{value}").count(),
                    "{locale}/{key}",
                );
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
