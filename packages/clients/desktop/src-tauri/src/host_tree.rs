//! A folder of a host with everything below it, asked of the hub for the page (#840).
//!
//! The page's other requests end after `HUB_REQUEST_TIMEOUT`. The hub answers this one only once
//! it has read the whole folder, which can take long: what ends it is the answer, the page, or
//! `NO_ANSWER_LIMIT`.

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use tokio::sync::Notify;

/// A reading that a person waits for ends long before; the hub itself sets no limit.
pub(crate) const NO_ANSWER_LIMIT: Duration = Duration::from_secs(24 * 60 * 60);

/// What ends each reading, by the id the page gave it.
static READINGS: LazyLock<Mutex<HashMap<String, Arc<Notify>>>> = LazyLock::new(Default::default);

/// The entry of a reading, whichever of it and its end the runtime takes first.
fn left(read_id: &str) -> Result<Arc<Notify>, String> {
    let mut readings = READINGS.lock().map_err(|_| "readings poisoned")?;
    Ok(readings.entry(read_id.to_string()).or_default().clone())
}

/// The hub's answer as it came, after its status in two bytes, high byte first.
#[tauri::command]
pub(crate) async fn read_host_tree(
    host_id: String,
    path: String,
    read_id: String,
) -> Result<tauri::ipc::Response, String> {
    let token = crate::relay_off_main_thread(crate::read_hub_auth_token);
    read(&host_id, &path, &read_id, token)
        .await
        .map(tauri::ipc::Response::new)
}

/// The page no longer waits for this reading: the hub is left, and stops reading the host.
#[tauri::command]
pub(crate) async fn cancel_host_tree(read_id: String) -> Result<(), String> {
    left(&read_id)?.notify_one();
    Ok(())
}

/// A new document waits for no reading of the last one, which could not say so as it went.
pub(crate) fn document_started() {
    if let Ok(mut readings) = READINGS.lock() {
        for (_, gone) in readings.drain() {
            gone.notify_one();
        }
    }
}

/// No error here names the folder: the page shows it, and a log may hold it.
pub(crate) async fn read(
    host_id: &str,
    path: &str,
    read_id: &str,
    token: impl Future<Output = Result<Option<String>, String>>,
) -> Result<Vec<u8>, String> {
    let gone = left(read_id)?;
    let answer = tokio::select! {
        biased;
        () = gone.notified() => Err("cancelled".to_string()),
        answer = ask(host_id, path, token) => answer,
    };
    if let Ok(mut readings) = READINGS.lock() {
        readings.remove(read_id);
    }
    answer
}

async fn ask(
    host_id: &str,
    path: &str,
    token: impl Future<Output = Result<Option<String>, String>>,
) -> Result<Vec<u8>, String> {
    let (port, client) = crate::hub_download_client(NO_ANSWER_LIMIT)?;
    let url = crate::host_url(port, host_id, "files/tree", path)?;
    let token = token.await?.ok_or("no hub token")?;
    let said = |error: reqwest::Error| crate::error_with_sources(&error.without_url());
    let mut response = client
        .get(url)
        .bearer_auth(token)
        .send()
        .await
        .map_err(said)?;
    let mut answer = response.status().as_u16().to_be_bytes().to_vec();
    while let Some(chunk) = response.chunk().await.map_err(said)? {
        answer.extend_from_slice(&chunk);
    }
    Ok(answer)
}
