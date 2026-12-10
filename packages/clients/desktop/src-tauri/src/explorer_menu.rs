//! Publishes Explorer state for the installed Windows package.

use std::sync::{Arc, Mutex};

#[derive(Clone, Default)]
pub(crate) struct ExplorerMenu(Arc<Mutex<Refresh>>);

#[derive(Default)]
struct Refresh {
    document: u64,
    generation: u64,
    can_publish: bool,
}

impl ExplorerMenu {
    pub(crate) fn document_started(&self) {
        if let Ok(mut current) = self.0.lock() {
            current.document += 1;
            current.generation = 0;
            current.can_publish = false;
        }
    }

    pub(super) fn begin(&self, document: u64, generation: u64) -> Result<bool, String> {
        let mut current = self.0.lock().map_err(|error| error.to_string())?;
        if current.document != document || generation < current.generation || generation == 0 {
            return Ok(false);
        }
        if generation > current.generation {
            current.generation = generation;
            current.can_publish = true;
        }
        Ok(current.can_publish)
    }

    /// Observe the hub's invalidation before the WebView receives it. An old
    /// result may already be staged on a worker while the WebView is notified.
    pub(crate) fn hub_frame_received(&self, bytes: &[u8]) {
        #[cfg(windows)]
        {
            #[derive(serde::Deserialize)]
            struct Notice<'a> {
                #[serde(rename = "type")]
                kind: &'a str,
                scope: Option<&'a str>,
            }

            let Ok(notice) = rmp_serde::from_slice::<Notice<'_>>(bytes) else {
                return;
            };
            if matches!(
                (notice.kind, notice.scope),
                ("LAUNCH_PROFILES_CHANGED", _) | ("HOSTS_CHANGED", Some("hosts" | "both"))
            ) {
                if let Ok(mut current) = self.0.lock() {
                    current.can_publish = false;
                }
            }
        }
        #[cfg(not(windows))]
        let _ = bytes;
    }

    #[cfg(any(windows, test))]
    fn publish(
        &self,
        document: u64,
        generation: u64,
        write: impl FnOnce() -> Result<(), String>,
    ) -> Result<bool, String> {
        let current = self.0.lock().map_err(|error| error.to_string())?;
        if current.document == document && current.generation == generation && current.can_publish {
            write()?;
            Ok(true)
        } else {
            Ok(false)
        }
    }
}

#[tauri::command]
pub(crate) fn get_explorer_menu_visible() -> Option<bool> {
    #[cfg(windows)]
    {
        lasterm_explorer_command::menu::MenuState::installed().map(|state| state.visible())
    }
    #[cfg(not(windows))]
    None
}

#[tauri::command]
pub(crate) fn set_explorer_menu_visible(visible: bool) -> Result<(), String> {
    #[cfg(windows)]
    if let Some(state) = lasterm_explorer_command::menu::MenuState::installed() {
        return state
            .set_visible(visible)
            .map_err(|error| error.to_string());
    }
    let _ = visible;
    Err("Windows Explorer integration is unavailable".to_string())
}

#[tauri::command]
pub(crate) fn get_explorer_profile_publisher(
    menu: tauri::State<'_, ExplorerMenu>,
) -> Result<Option<u64>, String> {
    if get_explorer_menu_visible().is_none() {
        return Ok(None);
    }
    let current = menu.0.lock().map_err(|error| error.to_string())?;
    Ok(Some(current.document))
}

#[tauri::command]
pub(crate) fn begin_explorer_profile_refresh(
    menu: tauri::State<'_, ExplorerMenu>,
    document: u64,
    generation: u64,
) -> Result<bool, String> {
    menu.begin(document, generation)
}

#[tauri::command]
pub(crate) async fn publish_explorer_profiles(
    menu: tauri::State<'_, ExplorerMenu>,
    document: u64,
    generation: u64,
    profiles: serde_json::Value,
) -> Result<bool, String> {
    #[cfg(windows)]
    {
        let menu = menu.inner().clone();
        tauri::async_runtime::spawn_blocking(move || {
            let state = lasterm_explorer_command::menu::MenuState::installed()
                .ok_or("Windows Explorer integration is unavailable".to_string())?;
            let prepared = state
                .prepare_profiles(&profiles.to_string())
                .map_err(|error| error.to_string())?;
            menu.publish(document, generation, || {
                prepared.commit().map_err(|error| error.to_string())
            })
        })
        .await
        .map_err(|error| error.to_string())?
    }
    #[cfg(not(windows))]
    {
        let _ = (menu, document, generation, profiles);
        Err("Windows Explorer integration is unavailable".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_new_refresh_invalidates_an_older_publication_even_if_it_never_publishes() {
        let menu = ExplorerMenu::default();
        menu.document_started();
        assert!(menu.begin(1, 1).unwrap());
        assert!(menu.begin(1, 2).unwrap());
        // Tauri may replay a command after the reply was lost.
        assert!(!menu.begin(1, 1).unwrap());
        assert!(menu.begin(1, 2).unwrap());
        assert!(!menu
            .publish(1, 1, || panic!("stale publication reached storage"))
            .unwrap());
        assert!(menu.publish(1, 2, || Ok(())).unwrap());
        menu.document_started();
        assert!(!menu.begin(1, 3).unwrap());
        assert!(menu.begin(2, 1).unwrap());
        assert!(!menu
            .publish(1, 2, || panic!("previous page reached storage"))
            .unwrap());
        assert!(menu.publish(2, 1, || Ok(())).unwrap());
    }

    #[cfg(windows)]
    #[test]
    fn a_hub_notice_invalidates_a_staged_refresh_before_the_next_webview_request() {
        fn frame(message: serde_json::Value) -> Vec<u8> {
            rmp_serde::to_vec_named(&message).unwrap()
        }

        let menu = ExplorerMenu::default();
        menu.document_started();
        let mut published = "previous valid menu";
        assert!(menu.begin(1, 1).unwrap());
        menu.hub_frame_received(&frame(serde_json::json!({
            "type": "HOSTS_CHANGED", "scope": "groups"
        })));
        assert!(menu.begin(1, 1).unwrap());

        menu.hub_frame_received(&frame(
            serde_json::json!({ "type": "LAUNCH_PROFILES_CHANGED" }),
        ));
        assert!(
            !menu.begin(1, 1).unwrap(),
            "IPC replay cannot revive a refresh"
        );
        assert!(!menu
            .publish(1, 1, || {
                published = "stale menu";
                Ok(())
            })
            .unwrap());
        assert_eq!(published, "previous valid menu");

        assert!(menu.begin(1, 2).unwrap());
        menu.hub_frame_received(&frame(serde_json::json!({
            "type": "HOSTS_CHANGED", "scope": "both"
        })));
        assert!(!menu
            .publish(1, 2, || panic!("stale host list reached storage"))
            .unwrap());

        assert!(menu.begin(1, 3).unwrap());
        assert!(menu
            .publish(1, 3, || {
                published = "new menu";
                Ok(())
            })
            .unwrap());
        assert_eq!(published, "new menu");
    }
}
