//! What the page asks of the download engine (#840), and the engine's
//! surroundings in the app: the hub this desktop established, the clock, the
//! disk, the page and the quit question.

use crate::download_disk::{Disk, RealDisk};
use crate::download_engine::{
    Ask, Count, Engine, Folder, Notice, Order, Report, Reveal, StartRequest, Update, WaitsFor,
    Whole, World,
};
use crate::download_record::PlanItem;
use crate::downloads;
use crate::logs_folder;
use crate::native_messages as messages;
use serde::Serialize;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};
use tauri::{Emitter, Manager};
use tauri_plugin_dialog::DialogExt;

/// What changed in the downloads, for the page.
const CHANGED_EVENT: &str = "downloads-changed";

/// The engine, as the commands find it.
pub(crate) struct Downloads(pub Arc<Engine>);

/// Open the records of this build's own data folder, and follow time from now on.
pub(crate) fn open(app: &tauri::AppHandle) -> Result<(), String> {
    let world = AppWorld {
        app: app.clone(),
        started: Instant::now(),
        client: Mutex::new(None),
    };
    let engine = Engine::open(Box::new(world), crate::get_state_dir()?.join("downloads"));
    app.manage(Downloads(engine.clone()));
    engine.follow();
    Ok(())
}

/// Leave the downloads in progress for the next start: the app is quitting.
pub(crate) fn interrupt_all(app: &tauri::AppHandle) {
    if let Some(downloads) = app.try_state::<Downloads>() {
        downloads.0.interrupt_all();
    }
}

/// Whether the last progress of a download may be lost by quitting now.
pub(crate) fn progress_at_risk(app: &tauri::AppHandle) -> bool {
    app.try_state::<Downloads>()
        .is_some_and(|downloads| downloads.0.progress_at_risk())
}

struct AppWorld {
    app: tauri::AppHandle,
    started: Instant,
    /// The client of the hub at this port and key.
    client: Mutex<Option<(u16, Vec<u8>, reqwest::Client)>>,
}

impl AppWorld {
    fn client(&self) -> Result<(u16, reqwest::Client), String> {
        let hub = crate::established_hub_connection()?;
        let mut cached = self
            .client
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some((port, key, client)) = &*cached {
            if *port == hub.port && *key == hub.expected_spki {
                return Ok((hub.port, client.clone()));
            }
        }
        let client = downloads::download_client(
            crate::pinned_hub_tls_config(hub.expected_spki.clone())?,
            crate::same_endpoint_redirects(),
            downloads::IDLE_LIMIT,
        )?;
        *cached = Some((hub.port, hub.expected_spki, client.clone()));
        Ok((hub.port, client))
    }
}

impl World for AppWorld {
    fn now(&self) -> Duration {
        self.started.elapsed()
    }

    fn wall(&self) -> u64 {
        SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .map_or(0, |since| since.as_millis() as u64)
    }

    fn disk(&self) -> &dyn Disk {
        &RealDisk
    }

    fn ask(&self, host_id: &str, path: &str) -> Result<Ask, WaitsFor> {
        let (port, client) = self.client().map_err(|_| WaitsFor::Hub)?;
        let url =
            crate::host_url(port, host_id, "files/content", path).map_err(|_| WaitsFor::Hub)?;
        let token = crate::lasterm_config_dir()
            .and_then(|config| crate::hub_auth_token_in(&config))
            .ok()
            .flatten()
            .ok_or(WaitsFor::Token)?;
        Ok(Ask { client, url, token })
    }

    fn locale(&self) -> &'static str {
        crate::native_locale(&self.app)
    }

    fn downloads_folder(&self) -> Option<PathBuf> {
        self.app.path().download_dir().ok()
    }

    fn changed(&self, update: &Update) {
        let _ = self.app.emit(CHANGED_EVENT, update);
    }

    fn report(&self, rev: u64, report: Report) {
        crate::update_uploads(&self.app, |gate| gate.report_downloads(rev, report));
    }
}

/// Run `work` off the main thread: it looks at the disk, or waits for it.
async fn off_the_main_thread<T: Send + 'static>(
    downloads: &Downloads,
    work: impl FnOnce(Arc<Engine>) -> T + Send + 'static,
) -> Result<T, String> {
    let engine = downloads.0.clone();
    tauri::async_runtime::spawn_blocking(move || work(engine))
        .await
        .map_err(|error| format!("the downloads did not answer: {error}"))
}

/// Every download with its items, for a page that starts. A `downloads-changed`
/// event whose `rev` is not above this one's is already in it.
#[tauri::command]
pub(crate) async fn downloads_state(
    downloads: tauri::State<'_, Downloads>,
) -> Result<Whole, String> {
    off_the_main_thread(&downloads, |engine| engine.whole()).await
}

/// The partials that could not be removed, each told once: asked when an event
/// says `notices`, and when the page starts.
#[tauri::command]
pub(crate) async fn take_download_notices(
    downloads: tauri::State<'_, Downloads>,
) -> Result<Vec<Notice>, String> {
    off_the_main_thread(&downloads, |engine| engine.take_notices()).await
}

/// The folder to offer: the last one used, else the system's Downloads.
#[tauri::command]
pub(crate) async fn download_destination(
    downloads: tauri::State<'_, Downloads>,
) -> Result<Option<Folder>, String> {
    off_the_main_thread(&downloads, |engine| engine.offered_folder()).await
}

/// "Change…": another folder, or null when the dialog was cancelled.
#[tauri::command]
pub(crate) async fn pick_download_folder(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    downloads: tauri::State<'_, Downloads>,
) -> Result<Option<Folder>, String> {
    let (tx, mut rx) = tauri::async_runtime::channel(1);
    // Of the window, so that a click on it does not hide the dialog behind it.
    app.dialog()
        .file()
        .set_parent(&window)
        .pick_folder(move |folder| {
            let _ = tx.blocking_send(folder);
        });
    let Some(selected) = rx.recv().await else {
        return Err("DIALOG_CLOSED: the folder dialog did not answer".to_string());
    };
    selected
        .map(|folder| {
            folder
                .into_path()
                .map(|path| downloads.0.chosen_folder(path))
                .map_err(|error| format!("INVALID_PATH: {error}"))
        })
        .transpose()
}

/// Where a file downloaded alone goes.
#[derive(Serialize)]
pub(crate) struct ChosenFile {
    #[serde(flatten)]
    folder: Folder,
    name: String,
}

/// The save dialog of one file, or null when it was cancelled. Its own question
/// is the answer for the file that has the name.
#[tauri::command]
pub(crate) async fn pick_download_file(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    downloads: tauri::State<'_, Downloads>,
    name: String,
) -> Result<Option<ChosenFile>, String> {
    let (tx, mut rx) = tauri::async_runtime::channel(1);
    downloads.0.save_dialog_opened();
    app.dialog()
        .file()
        .set_parent(&window)
        .set_title(messages::SAVE_DOWNLOAD.text(crate::native_locale(&app)))
        .set_file_name(&name)
        .save_file(move |path| {
            let _ = tx.blocking_send(path);
        });
    let chosen = rx
        .recv()
        .await
        .flatten()
        .and_then(|path| path.into_path().ok());
    let engine = downloads.0.clone();
    let found = tauri::async_runtime::spawn_blocking(move || engine.save_dialog_closed(chosen))
        .await
        .map_err(|error| format!("the downloads did not answer: {error}"))?;
    Ok(found.map(|(folder, name)| ChosenFile { folder, name }))
}

/// What of a plan already exists in a folder. The start that names this count
/// replaces these very files, whatever has their names by then.
#[tauri::command]
pub(crate) async fn count_download(
    downloads: tauri::State<'_, Downloads>,
    folder_id: String,
    items: Vec<PlanItem>,
) -> Result<Count, String> {
    off_the_main_thread(&downloads, move |engine| engine.count(&folder_id, &items)).await?
}

/// Start a download; its id.
#[tauri::command]
pub(crate) async fn start_host_download(
    downloads: tauri::State<'_, Downloads>,
    request: StartRequest,
) -> Result<String, String> {
    off_the_main_thread(&downloads, move |engine| engine.start(request)).await?
}

#[tauri::command]
pub(crate) async fn order_download(
    downloads: tauri::State<'_, Downloads>,
    id: String,
    order: Order,
) -> Result<(), String> {
    off_the_main_thread(&downloads, move |engine| engine.order(&id, order)).await?
}

/// "Show in folder": a file downloaded alone selected in its folder, else the destination.
#[tauri::command]
pub(crate) async fn reveal_download(
    app: tauri::AppHandle,
    downloads: tauri::State<'_, Downloads>,
    id: String,
) -> Result<(), String> {
    off_the_main_thread(&downloads, move |engine| {
        let shown = match engine.to_reveal(&id)? {
            Reveal::File(file) => logs_folder::select(&file),
            Reveal::Folder(folder) => logs_folder::show(&folder),
        };
        shown.map_err(|error| {
            messages::DOWNLOAD_FOLDER_OPEN_FAILED.with(crate::native_locale(&app), error)
        })
    })
    .await?
}

/// The hub's `[transfer]` settings, each time the page reads them. No unfinished
/// download is discarded before the first time.
#[tauri::command]
pub(crate) async fn set_download_settings(
    downloads: tauri::State<'_, Downloads>,
    max_concurrent: u32,
    keep_days: u32,
) -> Result<(), String> {
    off_the_main_thread(&downloads, move |engine| {
        engine.set_settings(max_concurrent, keep_days);
    })
    .await
}
