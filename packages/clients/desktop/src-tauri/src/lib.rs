use lasterm_process_lock::ProcessLock;
use window_material::WindowSurface;
#[cfg(test)]
#[path = "../build_channel.rs"]
mod build_channel;
mod channel;
mod display_language;
mod download_commands;
mod download_disk;
mod download_engine;
mod download_record;
mod downloads;
mod explorer_menu;
mod host_tree;
pub mod hub_log;
mod logs_folder;
mod native_messages;
mod open_folder;
mod store_updates;
pub mod tls_identity;
mod uploads;
pub mod window_material;
#[cfg(all(windows, not(dev)))]
mod windows_clipboard;
use base64::Engine;
use futures_util::{Sink, SinkExt, StreamExt};
use native_messages as messages;
use raw_window_handle::{
    DisplayHandle, HandleError, HasDisplayHandle, HasWindowHandle, RawDisplayHandle,
    RawWindowHandle, WindowHandle,
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::error::Error;
use std::io::{Read, Write};
#[cfg(unix)]
use std::os::unix::fs::{MetadataExt, PermissionsExt};
#[cfg(unix)]
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU16, AtomicU64, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::menu::{Menu, MenuBuilder, MenuItem, MenuItemBuilder, PredefinedMenuItem};
use tauri::tray::{TrayIcon, TrayIconBuilder};
use tauri::webview::{PageLoadEvent, PermissionKind, PermissionResponse};
use tauri::{Emitter, Manager, Url, WindowEvent};
use tauri_plugin_dialog::{
    DialogExt, MessageDialogBuilder, MessageDialogButtons, MessageDialogKind, MessageDialogResult,
};
use uploads::{Answer, Ending, Start, Step, TrayMenuTop, TrayTextStep};

/// The hub port, once the launch path resolved it. Zero until then.
///
/// Deliberately not 4100. An initial value that looks like a real port would be
/// handed to the client by any path that reached the window without resolving,
/// and the client would talk to whatever holds it — the shape of the defect this
/// file exists to remove. Zero cannot be dialled, so a miss is loud.
static HUB_PORT: AtomicU16 = AtomicU16::new(0);
static HUB_CONNECTION: Mutex<Option<HubConnection>> = Mutex::new(None);
static NEXT_RELAY_ID: AtomicU64 = AtomicU64::new(1);
static HUB_UPLOADS: OnceLock<Mutex<HashMap<u64, Arc<HubUpload>>>> = OnceLock::new();
static HUB_UPLOAD_DEADLINES: OnceLock<Arc<HubUploadDeadlines>> = OnceLock::new();
static ACTIVE_HUB_RELAYS: OnceLock<Mutex<HashSet<u64>>> = OnceLock::new();
static RELAY_RESPONSE_ACKS: OnceLock<Mutex<HashMap<u64, Arc<RelayResponseAck>>>> = OnceLock::new();
static HUB_WS_RELAYS: OnceLock<Mutex<HashMap<u64, HubWsRelay>>> = OnceLock::new();
/// What the launched sidecar has told us, as one value.
///
/// This was three atomics — announced port, exited flag, exit code — and no reader
/// of three independent cells can be sure it saw a consistent pair: the setup thread
/// could read a published port while a termination event was still queued, and both
/// of its exit checks would pass. One cell holding one state makes that unreadable
/// combination unrepresentable. Only the event task writes it, so an exit can never
/// be overtaken by a stale announcement.
///
/// Gated where it is read: only the release path launches a sidecar, and an ungated
/// declaration fails the dev build as dead code.
/// Not gated to the release cfg, unlike the launch path that uses it: `cargo test`
/// runs with `dev` set, and the supersession rule below is the whole reason this type
/// exists — a rule no test job could reach would be a rule nobody checks.
#[cfg_attr(dev, allow(dead_code))]
#[derive(Clone, Debug, PartialEq, Eq)]
enum HubState {
    /// Launched, nothing said yet.
    Starting,
    /// It announced this port on its own stdout, with nothing queued to contradict it.
    Serving(HubAnnouncement),
    /// It is gone. `None` means signalled, or the event stream ended without saying.
    Exited(Option<i32>),
}

#[cfg_attr(dev, allow(dead_code))]
static HUB_STATE: Mutex<HubState> = Mutex::new(HubState::Starting);

/// Publish a state, keeping an exit final: a late announcement must not resurrect a
/// child that has already gone.
#[cfg_attr(dev, allow(dead_code))]
fn publish_hub_state(next: HubState) {
    let Ok(mut state) = HUB_STATE.lock() else {
        eprintln!("[lasterm] hub state lock poisoned; treating the child as gone");
        return;
    };
    if matches!(&*state, HubState::Exited(_)) && !matches!(&next, HubState::Exited(_)) {
        return;
    }
    *state = next;
}

/// Put a hub that died back to `Starting`, so a new one can be launched (#143).
/// This is the one way out of `Exited`, and only one launch at a time takes it:
/// a second request finds `Starting`, and one while a hub serves finds `Serving`.
#[cfg_attr(dev, allow(dead_code))]
fn begin_hub_restart() -> bool {
    let Ok(mut state) = HUB_STATE.lock() else {
        return false;
    };
    if !matches!(&*state, HubState::Exited(_)) {
        return false;
    }
    *state = HubState::Starting;
    true
}

/// A relaunch that failed before its child said anything leaves no event to end
/// `Starting`. Ending it here keeps the dialog's Quit and Restart usable.
#[cfg_attr(dev, allow(dead_code))]
fn end_failed_hub_restart() {
    if let Ok(mut state) = HUB_STATE.lock() {
        if matches!(&*state, HubState::Starting) {
            *state = HubState::Exited(None);
        }
    }
}

/// What the window is told when the hub it was using dies (#143).
#[derive(Clone, serde::Serialize)]
struct HubExitNotice {
    code: Option<i32>,
}

/// Tell the window that the hub it was using is gone. A failure before the hub
/// ever served is the startup dialog's to report, so only a hub that served
/// gets here.
#[cfg_attr(dev, allow(dead_code))]
fn notify_hub_exit(app: &tauri::AppHandle, code: Option<i32>) {
    if let Err(error) = app.emit("hub-exited", HubExitNotice { code }) {
        eprintln!("[lasterm] could not tell the window the hub exited: {error}");
    }
}

/// Quit once the hub has died (#143). There is nothing for the quit coordinator
/// to do: the hub it talks to is gone, and the agent keeps the local terminals
/// for the next launch to reattach. While the hub runs, quitting goes through
/// the close gesture instead, so this refuses.
#[tauri::command]
fn quit_after_hub_exit(app: tauri::AppHandle) -> Result<(), String> {
    if !matches!(hub_state(), HubState::Exited(_)) {
        return Err("the hub is still running; quit through the close gesture".to_string());
    }
    QUIT_DECIDED.store(true, Ordering::SeqCst);
    app.exit(0);
    Ok(())
}

/// The folders File Explorer asked to open (#1236), for the page to start one
/// local terminal each: removed as they are returned, except that the token of
/// the previous call returns that call's batch again (a call repeated after a
/// lost reply, or after a reload).
#[tauri::command]
fn take_open_folder_requests(
    token: String,
    queue: tauri::State<'_, open_folder::OpenFolderQueue>,
) -> Vec<open_folder::FolderRequest> {
    queue.take(&token)
}

/// Whether folders from File Explorer wait, without taking them (#1236).
#[tauri::command]
fn has_open_folder_requests(queue: tauri::State<'_, open_folder::OpenFolderQueue>) -> bool {
    queue.has()
}

/// Launch a new hub after the one this desktop launched died (#143). The agent
/// kept the local terminals, so the new hub reattaches them. The window reloads
/// once this succeeds and reads the new port as a fresh launch would.
#[tauri::command]
async fn restart_hub_after_exit(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(dev)]
    {
        let _ = app;
        Err("a dev build does not launch its hub: restart `pnpm dev` instead".to_string())
    }
    #[cfg(not(dev))]
    {
        if !begin_hub_restart() {
            return Err("the hub is running, or already restarting".to_string());
        }
        // The launch waits on the child for up to 15 seconds: off the async runtime.
        let launched = tauri::async_runtime::spawn_blocking(move || launch_hub(&app))
            .await
            .map_err(|error| format!("the restart did not complete: {error}"))
            .and_then(|result| result);
        match launched {
            Ok(port) => {
                eprintln!("[lasterm] hub restarted on port {port}");
                Ok(())
            }
            Err(error) => {
                end_failed_hub_restart();
                Err(error)
            }
        }
    }
}

#[cfg_attr(dev, allow(dead_code))]
fn hub_state() -> HubState {
    match HUB_STATE.lock() {
        Ok(state) => state.clone(),
        // A poisoned lock means the writer panicked; the child's fate is unknown and
        // "still starting" is the one reading that would hang startup on it.
        Err(_) => HubState::Exited(None),
    }
}
/// The hub exits with this when another process already holds the single-hub lock.
///
/// It is the only proof available here that the thing occupying the port is our
/// own hub: `hub.lock` is 0600 in the user's state directory, so a process
/// belonging to another user cannot hold it. A health probe cannot establish
/// that — any local listener can answer 200 — which is why adoption is decided by
/// this code and not by a request (#170).
#[cfg(not(dev))]
const HUB_LOCK_HELD_EXIT_CODE: i32 = 73;
static TRAY_AVAILABLE: AtomicBool = AtomicBool::new(false);
static SHUTDOWN_CALLER_CLIENT_ID: OnceLock<Mutex<Option<String>>> = OnceLock::new();
static QUIT_COORDINATOR: OnceLock<Mutex<QuitCoordinator>> = OnceLock::new();
static WINDOW_CLOSE_COORDINATOR: OnceLock<Mutex<WindowCloseCoordinator>> = OnceLock::new();
static CLOSE_BEHAVIOR_TEMP_COUNTER: AtomicU16 = AtomicU16::new(0);
// These mirror the bounds in the hub. A request can take the full client
// timeout, then the hub's agent stopper can use its bound, then graceful
// shutdown has its own bound before it deletes runtime.json.
const HUB_AGENT_STOP_TIMEOUT_MS: u64 = 12_000;
/// The user-visible quit request gets 25 s: enough for the hub's 12 s agent
/// stopper and scheduling slack, but finite when the peer sends no headers.
const HUB_QUIT_REQUEST_TIMEOUT_MS: u64 = 25_000;
/// Covers TLS, request headers, and body transfer. A connected but silent hub
/// must not retain a desktop request or quit path indefinitely.
const HUB_REQUEST_TIMEOUT: Duration = Duration::from_millis(HUB_QUIT_REQUEST_TIMEOUT_MS);
const HUB_GRACEFUL_SHUTDOWN_TIMEOUT_MS: u64 = 10_000;
const HUB_QUIT_OBSERVE_TIMEOUT: Duration = Duration::from_millis(
    HUB_QUIT_REQUEST_TIMEOUT_MS + HUB_AGENT_STOP_TIMEOUT_MS + HUB_GRACEFUL_SHUTDOWN_TIMEOUT_MS,
);
const HUB_QUIT_OBSERVE_POLL: Duration = Duration::from_millis(50);
const WINDOW_CLOSE_PRESENTATION_ACK_TIMEOUT: Duration = Duration::from_secs(1);
const WINDOW_CLOSE_ANSWER_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_AGENT_BINARY_BYTES: u64 = 64 * 1024 * 1024;
const MAX_AGENT_MANIFEST_BYTES: u64 = 1024 * 1024;
/// One fixed IPC frame keeps a multipart file out of a JavaScript string and
/// bounds the native hand-off independently of the route's file-size cap.
const RELAY_CHUNK_BYTES: usize = 256 * 1024;
const RELAY_UPLOAD_QUEUE_CHUNKS: usize = 2;
const MAX_ACTIVE_RELAY_UPLOADS: usize = 4;
/// A desktop process has only a handful of concurrent foreground operations.
/// Refusing the ninth relay bounds their request/response threads and body pipes
/// instead of retaining work behind a local queue. The web client keeps two of
/// them free for its WebSocket and the one replacing it, reading this bound from
/// `ipc-contract.json`, which a test holds equal to it.
const MAX_ACTIVE_HUB_RELAYS: usize = 8;
/// What a raw-bytes command answers when its body reached it as JSON: the web
/// client recognises it by these words, from `ipc-contract.json` (#822).
const RAW_IPC_REFUSAL: &str = "must use Tauri raw IPC bytes";
/// This is deliberately no longer than reqwest's complete request timeout. An
/// abandoned webview can therefore retain at most one response frame for 25 s.
const HUB_RELAY_ACK_TIMEOUT: Duration = HUB_REQUEST_TIMEOUT;
/// Every native-to-webview relay frame has one identity envelope: relay id,
/// monotonically increasing position, and an OS-random acknowledgement token.
const RELAY_FRAME_ENVELOPE_BYTES: usize = 32;
const RELAY_RESPONSE_FRAME_HEADER_BYTES: usize = RELAY_FRAME_ENVELOPE_BYTES + 1;
const RELAY_RESPONSE_DATA_FRAME: u8 = 0;
const RELAY_RESPONSE_END_FRAME: u8 = 1;
const RELAY_RESPONSE_ERROR_FRAME: u8 = 2;
/// The largest WebSocket message the relay takes, from the webview and from the
/// hub: the hub's own limit (`WS_MAX_MESSAGE_BYTES` in its `ws-handler.ts`), so
/// that an upload's list it takes from a browser passes here too (#1459).
/// `MAX_RELAYED_MESSAGE_BYTES` in the web client's `desktop-ws-client.ts` is the
/// same. Nothing is reserved for it ahead of a message, and the relay reads the
/// next one from the hub only once the webview has taken the last.
const HUB_WS_MAX_MESSAGE_BYTES: usize = 100 * 1024 * 1024;
/// At most this many unsent webview-to-hub messages exist in native memory.
const HUB_WS_INPUT_QUEUE_MESSAGES: usize = 2;
const INSTANCE_ACQUIRE_RETRY_INTERVAL: Duration = Duration::from_millis(100);
const INSTANCE_HANDOFF_TIMEOUT: Duration = Duration::from_secs(5);
const INSTANCE_RAISE_TIMEOUT: Duration = Duration::from_secs(2);
const INSTANCE_RAISE_REQUEST: &[u8] = b"raise-v1\n";
const INSTANCE_RAISE_SUCCESS: &[u8] = b"ok\n";
const INSTANCE_RAISE_FAILURE: &[u8] = b"error\n";
const INSTANCE_RAISE_MAX_BYTES: usize = 64;

/// One parsed origin rather than a URL prefix. In particular, matching the host
/// exactly rejects lookalikes such as `tauri.localhost.example.com`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct WebviewOrigin {
    scheme: &'static str,
    host: &'static str,
    port: Option<u16>,
}

// Wry serves Tauri's custom protocol through an HTTP localhost workaround on
// Windows. Other desktop platforms keep Tauri's native custom protocol.
#[cfg(windows)]
const PACKAGED_WEBVIEW_ORIGIN: WebviewOrigin = WebviewOrigin {
    scheme: "http",
    host: "tauri.localhost",
    port: Some(80),
};
#[cfg(not(windows))]
const PACKAGED_WEBVIEW_ORIGIN: WebviewOrigin = WebviewOrigin {
    scheme: "tauri",
    host: "localhost",
    port: None,
};

const VITE_WEBVIEW_ORIGIN: WebviewOrigin = WebviewOrigin {
    scheme: "http",
    host: "localhost",
    port: Some(5173),
};

fn has_webview_origin(url: &Url, origin: WebviewOrigin) -> bool {
    url.scheme() == origin.scheme
        && url.host_str() == Some(origin.host)
        && url.port_or_known_default() == origin.port
}

/// The only documents a Lasterm webview may load. This is deliberately a
/// plain predicate so its security boundary is testable without a running
/// renderer.
fn allows_webview_navigation(url: &Url, development_build: bool) -> bool {
    has_webview_origin(url, PACKAGED_WEBVIEW_ORIGIN)
        || (development_build && has_webview_origin(url, VITE_WEBVIEW_ORIGIN))
}

fn allows_current_webview_navigation(url: &Url) -> bool {
    allows_webview_navigation(url, cfg!(dev))
}

/// A renderer never gets another native browsing context. This remains a plain
/// predicate so popup refusal is testable without a running renderer.
fn allows_webview_new_window(_url: &Url) -> bool {
    false
}

/// The shell's answer to a page's permission request: **Allow** for File
/// System Access, and only for the app's own document; every other kind, and
/// any other document, keeps the webview's default (#837).
///
/// Why it is answered at all: after a restart, a file handle read back from
/// IndexedDB is in the "prompt" state, and resuming an upload calls
/// `requestPermission` on it. WebView2 raises `PermissionRequested` for that
/// and shows no prompt of its own: unanswered, the promise stays pending for
/// ever (seen on WebView2 156). Answered Allow, it is granted at once.
///
/// Why it is safe: the page can only hold handles to files and folders the
/// user dropped or picked, and `requestPermission` still needs the click that
/// resumes the upload. The page's CSP loads no frame (`default-src 'none'`, no
/// `frame-src`), so the document asking is the window's own, whose origin is
/// checked here as the navigation boundary checks it: the packaged origin
/// (`http://tauri.localhost` on Windows), and Vite's in a development build.
///
/// What it costs, stated: WebView2 asks `FILE_READ_WRITE` even for a read, so
/// the grant is read-write, while the page never writes a local file; and
/// WebView2 saves the grant in the app's profile (`EBWebView` under
/// `%LOCALAPPDATA%\app.lasterm.desktop`), so later requests for that handle
/// are granted without coming here, still only after a click.
fn webview_permission_response(
    kind: PermissionKind,
    document: Option<&Url>,
    development_build: bool,
) -> PermissionResponse {
    match document {
        Some(document)
            if kind == PermissionKind::FileSystemAccess
                && allows_webview_navigation(document, development_build) =>
        {
            PermissionResponse::Allow
        }
        _ => PermissionResponse::Default,
    }
}

#[derive(Clone, Copy)]
enum AgentFileKind {
    Binary,
    Manifest,
}

impl AgentFileKind {
    fn max_bytes(self) -> u64 {
        match self {
            Self::Binary => MAX_AGENT_BINARY_BYTES,
            Self::Manifest => MAX_AGENT_MANIFEST_BYTES,
        }
    }
}

impl TryFrom<&str> for AgentFileKind {
    type Error = String;

    fn try_from(value: &str) -> Result<Self, Self::Error> {
        match value {
            "binary" => Ok(Self::Binary),
            "manifest" => Ok(Self::Manifest),
            _ => Err("INVALID_KIND: expected \"binary\" or \"manifest\"".to_string()),
        }
    }
}

#[derive(Serialize)]
struct PickedAgentFile {
    name: String,
    bytes: Vec<u8>,
}

#[derive(Clone, Deserialize)]
struct RuntimeInfo {
    pid: Option<u32>,
    // `port` and `spki` are read only by the dev build, which alone trusts the
    // record to find its hub (#183). The release build keeps them so a record is
    // still parsed whole, a missing port included.
    #[cfg_attr(not(dev), allow(dead_code))]
    port: u16,
    #[serde(rename = "instanceId")]
    instance_id: Option<String>,
    #[serde(rename = "ownerToken")]
    owner_token: Option<String>,
    /// Base64 DER SubjectPublicKeyInfo for the TLS listener named by `port`.
    #[cfg_attr(not(dev), allow(dead_code))]
    spki: Option<String>,
}

/// The one endpoint and public key this desktop has authorised for the current
/// process. It is established once at startup and never reconstructed from a
/// mutable discovery record while credentials are being relayed.
#[derive(Clone, Debug)]
struct HubConnection {
    port: u16,
    expected_spki: Vec<u8>,
    client: reqwest::blocking::Client,
}

/// The complete ready line written to a launched child's stdout. The port is
/// deliberately separate from the pin: it changes on every OS-assigned launch,
/// while the loopback hub identity does not.
#[derive(Clone, Debug, PartialEq, Eq)]
struct HubAnnouncement {
    port: u16,
    spki: Vec<u8>,
}

#[derive(Default, Deserialize, Serialize)]
struct HubPinStore {
    pins: HashMap<String, String>,
}

const LOOPBACK_HUB_PIN_KEY: &str = "https://127.0.0.1";
const HUB_PIN_STORE_FILE: &str = "known_hubs.json";

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
#[serde(rename_all = "camelCase")]
struct RelayHubRequest {
    method: String,
    path: String,
    port: u16,
    headers: Vec<(String, String)>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RelayHubHead {
    id: String,
    status: u16,
    status_text: String,
    headers: Vec<(String, String)>,
}

/// The two bounded queues which make an in-progress multipart upload a pipe,
/// not a `Vec` containing the file.
struct HubUpload {
    /// This mutex is the one owner of the upload lifecycle. `end_hub_upload`
    /// makes its terminal transition here; chunks hold the same lock while
    /// claiming their pipe position, so an accepted chunk is always written
    /// before any terminal frame.
    pipe: Mutex<HubUploadPipe>,
    chunk_finished: Condvar,
    response: Mutex<Option<mpsc::Receiver<HubUploadResponse>>>,
}

struct HubUploadPipe {
    sender: Option<mpsc::SyncSender<HubUploadFrame>>,
    phase: HubUploadPhase,
    chunk_in_flight: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum HubUploadPhase {
    Open,
    Ending,
    Finished,
    Aborted,
}

#[derive(Clone, Copy)]
enum HubUploadEndReason {
    Finish,
    Cancel,
    Expiry,
    ChunkFailure,
}

type HubUploadResponse = (
    Result<reqwest::blocking::Response, String>,
    HubRelayAdmission,
);

/// Admission follows the object that still owns the request, response, socket,
/// or worker thread. It is released structurally when that object is dropped.
struct HubRelayAdmission {
    id: u64,
}

impl HubRelayAdmission {
    fn id(&self) -> u64 {
        self.id
    }
}

impl Drop for HubRelayAdmission {
    fn drop(&mut self) {
        let _ = active_hub_relays()
            .lock()
            .map(|mut relays| relays.remove(&self.id));
    }
}

/// Upload-body termination is data on the pipe, not a side effect of dropping
/// its sender. Reqwest interprets `Ok(0)` as a completed HTTP body, so only an
/// explicit `Finished` frame may produce it. Every rejected relay instead
/// makes the body reader fail and forces reqwest to abandon the request.
enum HubUploadFrame {
    Data(Vec<u8>),
    Finished,
    Aborted,
}

/// One response has one outstanding frame at most. The sequence makes an ACK
/// attributable even when a frame reaches JavaScript before its command result.
struct RelayResponseAck {
    sender: mpsc::SyncSender<bool>,
    outstanding: Mutex<Option<RelayFrameIdentity>>,
    cancelled: AtomicBool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct RelayFrameIdentity {
    relay_id: u64,
    sequence: u64,
    acknowledgement_token: [u8; 16],
}

/// State owned by one IPC-backed hub WebSocket. The input and acknowledgement
/// queues are deliberately bounded: neither direction may turn a stopped
/// webview into an unbounded native queue.
struct HubWsRelay {
    input: tokio::sync::mpsc::Sender<Vec<u8>>,
    acknowledgement: tokio::sync::mpsc::Sender<RelayFrameIdentity>,
    outstanding: Arc<Mutex<Option<RelayFrameIdentity>>>,
    close: tokio::sync::mpsc::UnboundedSender<()>,
}

struct HubWsRelayReceivers {
    input: tokio::sync::mpsc::Receiver<Vec<u8>>,
    acknowledgement: tokio::sync::mpsc::Receiver<RelayFrameIdentity>,
    close: tokio::sync::mpsc::UnboundedReceiver<()>,
}

struct HubUploadReader {
    receiver: mpsc::Receiver<HubUploadFrame>,
    current: std::io::Cursor<Vec<u8>>,
    finished: bool,
    aborted: bool,
}

/// A single scheduler owns all upload deadlines. Removing an upload removes
/// its identity from both indexes, so short-lived uploads retain neither a
/// thread nor a dormant timer entry.
struct HubUploadDeadlines {
    state: Mutex<HubUploadDeadlineState>,
    changed: Condvar,
}

#[derive(Default)]
struct HubUploadDeadlineState {
    entries: HashMap<u64, Instant>,
    schedule: BTreeMap<Instant, HashSet<u64>>,
}

impl HubUploadDeadlines {
    fn insert(&self, upload_id: u64) {
        let deadline = Instant::now() + HUB_REQUEST_TIMEOUT;
        let mut state = self
            .state
            .lock()
            .expect("hub upload deadline lock poisoned");
        state.entries.insert(upload_id, deadline);
        state
            .schedule
            .entry(deadline)
            .or_default()
            .insert(upload_id);
        self.changed.notify_one();
    }

    fn remove(&self, upload_id: u64) {
        if let Ok(mut state) = self.state.lock() {
            if let Some(deadline) = state.entries.remove(&upload_id) {
                let remove_slot = if let Some(ids) = state.schedule.get_mut(&deadline) {
                    ids.remove(&upload_id);
                    ids.is_empty()
                } else {
                    false
                };
                if remove_slot {
                    state.schedule.remove(&deadline);
                }
            }
            self.changed.notify_one();
        }
    }

    #[cfg(test)]
    fn entry_count(&self) -> usize {
        self.state
            .lock()
            .map(|state| state.entries.len())
            .unwrap_or(0)
    }

    fn next_expired(&self) -> Vec<u64> {
        let mut state = self
            .state
            .lock()
            .expect("hub upload deadline lock poisoned");
        loop {
            let Some((&deadline, _)) = state.schedule.first_key_value() else {
                state = self
                    .changed
                    .wait(state)
                    .expect("hub upload deadline lock poisoned");
                continue;
            };
            let now = Instant::now();
            if deadline > now {
                let (next, _) = self
                    .changed
                    .wait_timeout(state, deadline.saturating_duration_since(now))
                    .expect("hub upload deadline lock poisoned");
                state = next;
                continue;
            }
            let ids = state.schedule.remove(&deadline).unwrap_or_default();
            for id in &ids {
                state.entries.remove(id);
            }
            return ids.into_iter().collect();
        }
    }
}

impl Read for HubUploadReader {
    fn read(&mut self, output: &mut [u8]) -> std::io::Result<usize> {
        if self.finished {
            return Ok(0);
        }
        if self.aborted {
            return Err(std::io::Error::new(
                std::io::ErrorKind::Interrupted,
                "multipart relay upload was aborted",
            ));
        }
        loop {
            let read = self.current.read(output)?;
            if read != 0 {
                return Ok(read);
            }
            match self.receiver.recv() {
                Ok(HubUploadFrame::Data(next)) => self.current = std::io::Cursor::new(next),
                Ok(HubUploadFrame::Finished) => {
                    self.finished = true;
                    return Ok(0);
                }
                Ok(HubUploadFrame::Aborted) => {
                    self.aborted = true;
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::Interrupted,
                        "multipart relay upload was aborted",
                    ));
                }
                Err(_) => {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::BrokenPipe,
                        "multipart relay upload ended without a completion frame",
                    ))
                }
            }
        }
    }
}

enum RuntimeLoadResult {
    Absent,
    Present(RuntimeInfo),
    Unreadable(String),
}

#[derive(Deserialize)]
struct QuitResponseBody {
    message: Option<String>,
    others: Option<usize>,
}

/// A desktop-owned authority.
///
/// This lives in a host-local runtime directory rather than the configurable state
/// directory. `flock` semantics on network-backed state filesystems are too variable
/// to claim single-instance correctness, and state storage is user-configurable.
struct DesktopInstance {
    _lock: ProcessLock,
    endpoint: DesktopRaiseEndpoint,
    raise_listener: Option<DesktopRaiseListener>,
}

impl Drop for DesktopInstance {
    fn drop(&mut self) {
        // Stop and unlink the endpoint before releasing the authority lock. A
        // successor may bind as soon as that lock is free, so reversing this
        // order would briefly leave two listeners reachable on different
        // socket inodes.
        self.raise_listener.take();
    }
}

enum DesktopInstanceStartup {
    Primary(DesktopInstance),
    Secondary,
}

/// The only local endpoint through which a second desktop process may ask the
/// lock holder to raise its main window. The endpoint is deliberately separate
/// from the lock: its presence never decides whether an instance is running.
#[derive(Clone, Debug)]
struct DesktopRaiseEndpoint {
    #[cfg(unix)]
    path: PathBuf,
    #[cfg(windows)]
    pipe_name: String,
}

/// Owns the cleanup signal for the rare single-message listener.
struct DesktopRaiseListener {
    stop: Arc<AtomicBool>,
    #[cfg(unix)]
    path: PathBuf,
}

impl Drop for DesktopRaiseListener {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        #[cfg(unix)]
        {
            #[expect(
                clippy::disallowed_methods,
                reason = "removes the Unix desktop-raise socket, not a protected file"
            )]
            if let Err(error) = std::fs::remove_file(&self.path) {
                if error.kind() != std::io::ErrorKind::NotFound {
                    eprintln!(
                        "[lasterm] failed to remove desktop raise socket {}: {error}",
                        self.path.display()
                    );
                }
            }
        }
    }
}

fn desktop_instance_lock_path() -> Result<PathBuf, String> {
    #[cfg(unix)]
    {
        // XDG_RUNTIME_DIR is intentionally not consulted. A graphical launcher
        // exports it while a bare shell often does not, which used to create two
        // different authorities for the same uid. The sticky /tmp parent lets this
        // uid-owned, mode-0700 child remain private and stable across both launches.
        let uid = unsafe { libc::getuid() };
        let xdg_runtime_dir = std::env::var_os("XDG_RUNTIME_DIR");
        let runtime_dir = unix_desktop_runtime_dir_for_environment(uid, xdg_runtime_dir.as_deref());
        prepare_runtime_dir(&runtime_dir)?;
        Ok(runtime_dir.join("desktop-instance.lock"))
    }
    #[cfg(windows)]
    {
        windows_desktop_instance_lock_path(std::env::var_os("LOCALAPPDATA"), channel::base_name())
    }
}

#[cfg(unix)]
fn unix_desktop_runtime_dir(uid: u32) -> PathBuf {
    unix_desktop_runtime_dir_for_environment_at(Path::new("/tmp"), uid, None)
}

#[cfg(unix)]
fn unix_desktop_runtime_dir_for_environment(
    uid: u32,
    _xdg_runtime_dir: Option<&std::ffi::OsStr>,
) -> PathBuf {
    unix_desktop_runtime_dir(uid)
}

#[cfg(unix)]
fn unix_desktop_runtime_dir_for_environment_at(
    base: &Path,
    uid: u32,
    _xdg_runtime_dir: Option<&std::ffi::OsStr>,
) -> PathBuf {
    base.join(format!("{}-{uid}", channel::base_name()))
}

#[cfg(unix)]
fn desktop_raise_endpoint(lock_path: &Path) -> Result<DesktopRaiseEndpoint, String> {
    let runtime_dir = lock_path.parent().ok_or_else(|| {
        format!(
            "cannot establish desktop raise endpoint for lock without parent: {}",
            lock_path.display()
        )
    })?;
    Ok(DesktopRaiseEndpoint {
        path: runtime_dir.join("desktop-raise.sock"),
    })
}

/// The raise pipe of a channel: `\\.\pipe\<base>-desktop-raise-<user>` (#1084).
#[cfg(any(windows, test))]
fn desktop_raise_pipe_name(base: &str, username: &str) -> String {
    format!(r"\\.\pipe\{base}-desktop-raise-{username}")
}

#[cfg(windows)]
fn desktop_raise_endpoint(lock_path: &Path) -> Result<DesktopRaiseEndpoint, String> {
    // Named pipes are machine-global. Match the agent daemon's user-scoped
    // naming, while the owner-only DACL below is the actual access boundary.
    let username = std::env::var("USERNAME").unwrap_or_else(|_| "default".to_string());
    let pipe_name = desktop_raise_pipe_name(channel::base_name(), &username);
    // A test takes a lock of its own, in a directory of its own. A pipe of its
    // own too keeps it from reaching, and raising, a Lasterm running on the
    // same machine, which also made the handoff test fail there.
    #[cfg(test)]
    let pipe_name = {
        use std::hash::{Hash, Hasher};
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        lock_path.hash(&mut hasher);
        format!("{pipe_name}-test-{:016x}", hasher.finish())
    };
    #[cfg(not(test))]
    let _ = lock_path;
    Ok(DesktopRaiseEndpoint { pipe_name })
}

#[cfg(any(target_os = "windows", test))]
fn windows_desktop_instance_lock_path(
    local_app_data: Option<std::ffi::OsString>,
    base: &str,
) -> Result<PathBuf, String> {
    let local_app_data = local_app_data
        .filter(|path| !path.is_empty())
        .ok_or_else(|| {
            "cannot establish the desktop single-instance lock: LOCALAPPDATA is absent or empty"
                .to_string()
        })?;

    let local_app_data_path = PathBuf::from(&local_app_data);
    if is_windows_unc_path(&local_app_data_path) {
        return Err(format!(
            "refusing desktop runtime directory {}: LOCALAPPDATA must be host-local, not UNC",
            local_app_data_path.display()
        ));
    }
    if !local_app_data_path.is_absolute() {
        return Err(format!(
            "refusing desktop runtime directory from LOCALAPPDATA={}: the value must be absolute",
            local_app_data_path.display()
        ));
    }

    // LOCALAPPDATA is the non-roaming application-data location, so this runtime
    // authority remains host-local. It is under the user's profile, whose default
    // ACL already excludes other users; a full ACL audit is intentionally out of
    // scope here.
    let runtime_dir = local_app_data_path.join(base).join("runtime");
    prepare_windows_runtime_dir(&runtime_dir)?;
    Ok(runtime_dir.join("desktop-instance.lock"))
}

#[cfg(any(target_os = "windows", test))]
fn is_windows_unc_path(path: &Path) -> bool {
    let path = path.as_os_str().to_string_lossy();
    path.starts_with(r"\\") || path.starts_with("//")
}

#[cfg(any(target_os = "windows", test))]
fn prepare_windows_runtime_dir(path: &Path) -> Result<(), String> {
    if !path.is_absolute() {
        return Err(format!(
            "refusing desktop runtime directory {}: it is not absolute",
            path.display()
        ));
    }

    let directory = lasterm_protected_fs::open_directory(path, true, 0o700).map_err(|error| {
        format!(
            "cannot create desktop runtime directory {}: {error}",
            path.display()
        )
    })?;
    let metadata = directory.metadata().map_err(|error| {
        format!(
            "refusing desktop runtime directory {}: {error}",
            path.display()
        )
    })?;
    validate_windows_runtime_dir(
        path,
        &metadata,
        windows_metadata_is_reparse_point(&metadata),
    )
}

#[cfg(any(target_os = "windows", test))]
/// Windows validation is deliberately narrower than the Unix branch's, and the
/// difference is a decision rather than an omission.
///
/// On Unix the runtime directory can sit under `/tmp`, which every user can write,
/// so ownership and mode have to be checked: the location proves nothing. On Windows
/// it sits under `%LOCALAPPDATA%`, inside the user's profile, whose ACL already
/// excludes other users — **the location is the property**, and re-deriving it from
/// an ACL audit would restate what the profile already guarantees while adding a
/// dependency and a second thing to keep correct.
///
/// So no ACL is read here, and no ancestor chain is walked. What is checked is that
/// the final component is a real directory rather than a reparse point, because a
/// junction is the one way a path under the profile can lead somewhere else.
///
/// The limit that leaves: an ancestor replaced between this check and the lock's
/// open would go unnoticed. Closing it needs a descent that opens each component and
/// re-verifies by handle, which the risk here does not justify.
fn validate_windows_runtime_dir(
    path: &Path,
    metadata: &std::fs::Metadata,
    is_reparse_point: bool,
) -> Result<(), String> {
    if is_reparse_point || metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(format!(
            "refusing desktop runtime directory {}: it is not a real directory",
            path.display()
        ));
    }
    Ok(())
}

#[cfg(target_os = "windows")]
fn windows_metadata_is_reparse_point(metadata: &std::fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;

    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

#[cfg(all(not(target_os = "windows"), test))]
fn windows_metadata_is_reparse_point(_: &std::fs::Metadata) -> bool {
    false
}

#[cfg(unix)]
fn prepare_runtime_dir(path: &Path) -> Result<(), String> {
    if !path.is_absolute() {
        return Err(format!(
            "refusing desktop runtime directory {}: it is not absolute",
            path.display()
        ));
    }

    let directory = lasterm_protected_fs::open_directory(path, true, 0o700).map_err(|error| {
        format!(
            "cannot create desktop runtime directory {}: {error}",
            path.display()
        )
    })?;
    let metadata = directory.metadata().map_err(|error| {
        format!(
            "refusing desktop runtime directory {}: {error}",
            path.display()
        )
    })?;
    validate_runtime_dir(path, &metadata)
}

#[cfg(unix)]
fn validate_runtime_dir(path: &Path, metadata: &std::fs::Metadata) -> Result<(), String> {
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(format!(
            "refusing desktop runtime directory {}: it is not a real directory",
            path.display()
        ));
    }
    let uid = unsafe { libc::getuid() };
    if metadata.uid() != uid {
        return Err(format!(
            "refusing desktop runtime directory {}: it is not owned by the current user",
            path.display()
        ));
    }
    if metadata.mode() & 0o022 != 0 {
        return Err(format!(
            "refusing desktop runtime directory {}: group or other may write it",
            path.display()
        ));
    }
    Ok(())
}

fn acquire_desktop_instance(
    folder: Option<&open_folder::FolderRequest>,
) -> Result<DesktopInstanceStartup, String> {
    let lock_path = desktop_instance_lock_path()?;
    let endpoint = desktop_raise_endpoint(&lock_path)?;
    if started_by_restart() {
        wait_for_desktop_instance_lock(&lock_path);
    }
    acquire_desktop_instance_with(&lock_path, &endpoint, folder)
}

/// A start without a folder raises the running instance; one with a folder
/// hands it the folder (#1236).
fn acquire_desktop_instance_with(
    lock_path: &Path,
    endpoint: &DesktopRaiseEndpoint,
    folder: Option<&open_folder::FolderRequest>,
) -> Result<DesktopInstanceStartup, String> {
    match folder {
        None => acquire_desktop_instance_at(lock_path, endpoint),
        Some(folder) => acquire_desktop_instance_for_folder(lock_path, endpoint, folder),
    }
}

/// A start with a folder (#1236): the primary when the lock is free, else the
/// folder handed to the running instance.
fn acquire_desktop_instance_for_folder(
    lock_path: &Path,
    endpoint: &DesktopRaiseEndpoint,
    folder: &open_folder::FolderRequest,
) -> Result<DesktopInstanceStartup, String> {
    let try_lock = || {
        ProcessLock::try_acquire(lock_path).map_err(|error| {
            format!(
                "cannot acquire desktop lock {}: {error}",
                lock_path.display()
            )
        })
    };
    #[cfg(windows)]
    let endpoint_name = endpoint.pipe_name.clone();
    #[cfg(unix)]
    let endpoint_name = endpoint.path.display().to_string();
    let send = |wait| open_folder::send_open_request(&endpoint_name, folder, wait);
    match open_folder::hand_off_open(try_lock, send, &open_folder::SystemClock)? {
        open_folder::OpenHandoff::Primary(lock) => {
            Ok(DesktopInstanceStartup::Primary(DesktopInstance {
                _lock: lock,
                endpoint: endpoint.clone(),
                raise_listener: None,
            }))
        }
        open_folder::OpenHandoff::Delivered => Ok(DesktopInstanceStartup::Secondary),
    }
}

/// Whether this process is the one a restart started, asked once: a child of
/// this process must not inherit the wait.
fn started_by_restart() -> bool {
    let restarted = std::env::var_os(RESTART_WAIT_ENV).is_some();
    if restarted {
        std::env::remove_var(RESTART_WAIT_ENV);
    }
    restarted
}

/// Wait for the process being replaced to let go of the single-instance lock.
/// Giving up means starting anyway, which ends as a second instance would.
fn wait_for_desktop_instance_lock(lock_path: &Path) {
    for _ in 0..RESTART_LOCK_TRIES {
        match ProcessLock::try_acquire(lock_path) {
            Ok(Some(lock)) => {
                drop(lock);
                return;
            }
            _ => std::thread::sleep(RESTART_LOCK_WAIT),
        }
    }
    eprintln!("[lasterm] WARN: the replaced desktop still holds the instance lock");
}

fn acquire_desktop_instance_at(
    lock_path: &Path,
    endpoint: &DesktopRaiseEndpoint,
) -> Result<DesktopInstanceStartup, String> {
    acquire_desktop_instance_at_with_raise(lock_path, endpoint, request_desktop_raise)
}

fn acquire_desktop_instance_at_with_raise<R>(
    lock_path: &Path,
    endpoint: &DesktopRaiseEndpoint,
    request_raise: R,
) -> Result<DesktopInstanceStartup, String>
where
    R: Fn(&DesktopRaiseEndpoint) -> RaiseRequestResult,
{
    match ProcessLock::try_acquire(lock_path).map_err(|error| {
        format!(
            "cannot acquire desktop lock {}: {error}",
            lock_path.display()
        )
    })? {
        Some(lock) => Ok(DesktopInstanceStartup::Primary(DesktopInstance {
            _lock: lock,
            endpoint: endpoint.clone(),
            raise_listener: None,
        })),
        None => {
            let deadline = Instant::now() + INSTANCE_HANDOFF_TIMEOUT;
            loop {
                // The primary may still be in setup and deliberately has no
                // listener yet. Keep retrying the endpoint for the entire
                // handoff budget rather than treating the first refusal as its
                // final state.
                match request_raise(endpoint) {
                    RaiseRequestResult::Raised => return Ok(DesktopInstanceStartup::Secondary),
                    RaiseRequestResult::Failed => {
                        return Err(
                            "The running Lasterm instance could not show its window.".to_string()
                        )
                    }
                    RaiseRequestResult::Unanswered => {}
                }
                if let Some(lock) = ProcessLock::try_acquire(lock_path).map_err(|error| {
                    format!(
                        "cannot acquire desktop lock {}: {error}",
                        lock_path.display()
                    )
                })? {
                    return Ok(DesktopInstanceStartup::Primary(DesktopInstance {
                        _lock: lock,
                        endpoint: endpoint.clone(),
                        raise_listener: None,
                    }));
                }
                if Instant::now() >= deadline {
                    return Err(
                        "A running Lasterm instance did not answer the request to show its window."
                            .to_string(),
                    );
                }
                std::thread::sleep(INSTANCE_ACQUIRE_RETRY_INTERVAL);
            }
        }
    }
}

enum RaiseRequestResult {
    Raised,
    Failed,
    Unanswered,
}

/// Dispatch UI work to the Tauri main thread and wait for that work, rather
/// than merely waiting for it to be queued. This is the acknowledgement P2
/// needs: success reaches the peer only after both native calls completed.
/// What the work returns comes back with it.
fn run_after_main_thread_action<S, A, T>(schedule: S, action: A) -> Result<T, String>
where
    S: FnOnce(Box<dyn FnOnce() + Send>) -> Result<(), String>,
    A: FnOnce() -> Result<T, String> + Send + 'static,
    T: Send + 'static,
{
    let (completed_tx, completed_rx) = mpsc::sync_channel(1);
    schedule(Box::new(move || {
        let _ = completed_tx.send(action());
    }))?;
    completed_rx
        .recv_timeout(INSTANCE_RAISE_TIMEOUT)
        .map_err(|error| format!("the main-thread window raise did not complete: {error}"))?
}

trait WindowRaiseTarget {
    fn label(&self) -> &str;
    fn unminimize(&self) -> Result<(), String>;
    fn show(&self) -> Result<(), String>;
    fn focus(&self) -> Result<(), String>;
}

/// The outcomes of presenting the main window at startup.
///
/// A failure to find or show the window leaves the application without any
/// usable UI and is fatal. Focus is helpful but not required to use a shown
/// window, so its error is retained for reporting while startup continues.
#[derive(Debug, PartialEq, Eq)]
enum MainWindowStartupOutcome {
    Fatal(String),
    Shown { focus_error: Option<String> },
}

// ── Window surface (see-through vs material) ─────────────────────────────────

/// Set when the quit under way is a restart: the app comes back instead of
/// ending. A window is built for its background, so a background that needs the
/// other window is worn after a relaunch and not before.
static RESTART_AFTER_QUIT: AtomicBool = AtomicBool::new(false);

/// Set once leaving has been decided, and never cleared.
///
/// Every close of the main window is turned into the question of what closing
/// should do — except the close that *is* the leaving. Tauri asks a window to
/// close on its way out, and a handler that answers that one with the question
/// again vetoes the exit it was told to perform: the hub stops, the agent with
/// it, and the window stays on screen showing terminals whose hub is gone
/// (#440).
static QUIT_DECIDED: AtomicBool = AtomicBool::new(false);

/// Passed to the process a restart starts, which must wait for the one it
/// replaces to let go of the single-instance lock. Without the wait the new
/// process reads a held lock, calls itself a second instance, and leaves —
/// raising a window that is on its way out.
const RESTART_WAIT_ENV: &str = "LASTERM_RESTART_WAIT";

/// How long the replacement waits for the lock, and how often it looks.
const RESTART_LOCK_TRIES: u32 = 200;
const RESTART_LOCK_WAIT: Duration = Duration::from_millis(50);

/// The file where the desktop keeps the background its window was last asked
/// for. The setting of record lives in the profile the hub resolves; this is
/// only what the window must be built as, and it has to be readable before
/// there is a hub to ask.
const WINDOW_BACKGROUND_FILE: &str = "window-background";

/// Build the main window on the given surface, with the new-window boundary.
fn build_main_window<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    surface: WindowSurface,
) -> Result<tauri::WebviewWindow<R>, Box<dyn Error>> {
    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|window| window.label == "main")
        .ok_or("tauri.conf.json is missing the main window configuration")?
        .clone();
    let builder = tauri::WebviewWindowBuilder::from_config(app, &config)?
        .transparent(matches!(surface, WindowSurface::Alpha))
        .on_new_window(|url, _features| {
            if !allows_webview_new_window(&url) {
                // Without the address: a terminal may have printed it (#1215).
                eprintln!("[lasterm] refused webview new-window request");
            }
            tauri::webview::NewWindowResponse::Deny
        });
    #[cfg(all(windows, not(dev)))]
    let clipboard = windows_clipboard::ClipboardStartup::default();
    #[cfg(all(windows, not(dev)))]
    let builder = {
        let navigation = clipboard.clone();
        let resources = clipboard.clone();
        builder
            .on_navigation(move |url| navigation.allow_navigation(url))
            .on_web_resource_request(move |_, response| {
                if resources.block_script_reads() {
                    response.headers_mut().append(
                        "permissions-policy",
                        tauri::http::HeaderValue::from_static("clipboard-read=()"),
                    );
                }
            })
    };
    let window = builder.build()?;
    #[cfg(all(windows, not(debug_assertions)))]
    install_desktop_context_menu(&window);
    #[cfg(all(windows, not(dev)))]
    clipboard.initialize(&window);
    Ok(window)
}

#[cfg(all(windows, not(debug_assertions)))]
fn install_desktop_context_menu<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>) {
    use webview2_com::{
        take_pwstr, ContextMenuRequestedEventHandler,
        Microsoft::Web::WebView2::Win32::ICoreWebView2_11,
    };
    use windows::core::{Interface, BOOL, PWSTR};

    if let Err(error) = window.with_webview(|webview| unsafe {
        let result = webview.controller().CoreWebView2().and_then(|core| {
            let mut token = 0;
            let handler = ContextMenuRequestedEventHandler::create(Box::new(|_, args| {
                let Some(args) = args else { return Ok(()) };
                args.SetHandled(true)?;
                let mut editable = BOOL(0);
                args.ContextMenuTarget()?.IsEditable(&mut editable)?;
                if !editable.as_bool() {
                    return Ok(());
                }

                let items = args.MenuItems()?;
                let mut count = 0;
                items.Count(&mut count)?;
                let mut kept = false;
                for index in (0..count).rev() {
                    let mut name = PWSTR::null();
                    items.GetValueAtIndex(index)?.Name(&mut name)?;
                    if matches!(
                        take_pwstr(name).as_str(),
                        "cut" | "copy" | "paste" | "selectAll"
                    ) {
                        kept = true;
                    } else {
                        items.RemoveValueAtIndex(index)?;
                    }
                }
                if kept {
                    args.SetHandled(false)?;
                }
                Ok(())
            }));
            core.cast::<ICoreWebView2_11>()?
                .add_ContextMenuRequested(&handler, &mut token)
        });
        if let Err(error) = result {
            eprintln!("[lasterm] WARN: cannot filter the WebView context menu: {error}");
        }
    }) {
        eprintln!("[lasterm] WARN: cannot reach the webview: {error}");
    }
}

/// Clear the webview's own background so the material DWM paints for the
/// window reaches the page. Without this the webview paints every pixel and
/// the material is never seen.
#[cfg(windows)]
fn clear_webview_background<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Controller2, COREWEBVIEW2_COLOR,
    };
    use windows::core::Interface;

    if let Err(error) = window.with_webview(|webview| unsafe {
        match webview.controller().cast::<ICoreWebView2Controller2>() {
            Ok(controller) => {
                if let Err(error) = controller.SetDefaultBackgroundColor(COREWEBVIEW2_COLOR {
                    A: 0,
                    R: 0,
                    G: 0,
                    B: 0,
                }) {
                    eprintln!("[lasterm] WARN: cannot clear the webview background: {error}");
                }
            }
            Err(error) => {
                eprintln!("[lasterm] WARN: this WebView2 has no clearable background: {error}");
            }
        }
    }) {
        eprintln!("[lasterm] WARN: cannot reach the webview: {error}");
    }
}

#[cfg(not(windows))]
fn clear_webview_background<R: tauri::Runtime>(_window: &tauri::WebviewWindow<R>) {}

/// Put the page in front of the material DWM paints, rather than in front of
/// the window's own opaque client area.
///
/// `DWMWA_SYSTEMBACKDROP_TYPE`, which is all `window-vibrancy` sets, only says
/// *which* material DWM should paint. It paints it behind a client area the
/// window still fills, so none of it is ever seen: measured on this machine,
/// the backdrop was live on the window while every pixel of the terminal
/// composited over black — a light theme at 69 % read as flat grey, and the
/// three modes looked identical (#62).
///
/// Extending the frame across the whole client area is the sheet of glass that
/// lets what the page leaves unpainted be the material instead. A window
/// carrying no material takes its client area back.
#[cfg(windows)]
fn extend_frame_for_material<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>, material: bool) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::Graphics::Dwm::DwmExtendFrameIntoClientArea;
    use windows::Win32::UI::Controls::MARGINS;

    let handle = match window.hwnd() {
        Ok(handle) => handle,
        Err(error) => {
            eprintln!("[lasterm] WARN: cannot reach the window to extend its frame: {error}");
            return;
        }
    };
    // -1 on every side is the documented "sheet of glass": the frame covers the
    // client area whole. 0 gives it back.
    let margins = if material {
        MARGINS {
            cxLeftWidth: -1,
            cxRightWidth: -1,
            cyTopHeight: -1,
            cyBottomHeight: -1,
        }
    } else {
        MARGINS::default()
    };
    // SAFETY: the handle belongs to a window this process owns and is alive for
    // the call; the margins live until it returns.
    if let Err(error) = unsafe { DwmExtendFrameIntoClientArea(HWND(handle.0 as *mut _), &margins) }
    {
        eprintln!("[lasterm] WARN: cannot extend the window frame: {error}");
    }
}

#[cfg(not(windows))]
fn extend_frame_for_material<R: tauri::Runtime>(
    _window: &tauri::WebviewWindow<R>,
    _material: bool,
) {
}

/// The file remembering whether the theme in use is a dark one.
const WINDOW_TONE_FILE: &str = "window-tone";

/// Tell DWM which tint to paint its material in.
///
/// Mica and Acrylic come in a light and a dark tint, and DWM takes the choice
/// from the window, never from the page: a dark theme under the light tint
/// reads as a pale film over everything. The window carries no decorations, so
/// this attribute does nothing else here.
#[cfg(windows)]
fn set_window_tone<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>, dark: bool) {
    use windows::core::BOOL;
    use windows::Win32::Foundation::HWND;
    use windows::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_USE_IMMERSIVE_DARK_MODE};

    let handle = match window.hwnd() {
        Ok(handle) => handle,
        Err(error) => {
            eprintln!("[lasterm] WARN: cannot reach the window to set its tone: {error}");
            return;
        }
    };
    let dark = BOOL::from(dark);
    // SAFETY: the handle belongs to a window this process owns and is alive for
    // the call; the value lives until it returns.
    if let Err(error) = unsafe {
        DwmSetWindowAttribute(
            HWND(handle.0 as *mut _),
            DWMWA_USE_IMMERSIVE_DARK_MODE,
            &raw const dark as *const _,
            std::mem::size_of::<BOOL>() as u32,
        )
    } {
        eprintln!("[lasterm] WARN: cannot set the window tone: {error}");
    }
}

#[cfg(not(windows))]
fn set_window_tone<R: tauri::Runtime>(_window: &tauri::WebviewWindow<R>, _dark: bool) {}

/// Give the window its large icon, the one the taskbar and Alt+Tab draw.
///
/// Tauri sets only the small one (`WM_SETICON`, `ICON_SMALL`). Without a large
/// icon the taskbar asks the shell for the executable's, through an icon cache
/// kept per path; once the executable has been replaced in place, that cache
/// can answer with the generic application icon. The icon is the bundle's own,
/// embedded by tauri-build as resource 32512, at the size the system asks for.
/// It lives as long as the window, so it is never destroyed.
#[cfg(windows)]
fn set_taskbar_icon<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>) {
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{HINSTANCE, HWND, LPARAM, WPARAM};
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::WindowsAndMessaging::{
        GetSystemMetrics, LoadImageW, SendMessageW, ICON_BIG, IMAGE_ICON, LR_DEFAULTCOLOR,
        SM_CXICON, SM_CYICON, WM_SETICON,
    };

    /// tauri-build's resource id for the application icon.
    const APP_ICON_RESOURCE: usize = 32512;

    let handle = match window.hwnd() {
        Ok(handle) => handle,
        Err(error) => {
            eprintln!("[lasterm] WARN: cannot reach the window to set its taskbar icon: {error}");
            return;
        }
    };
    // SAFETY: the module is this executable, alive for the process; the
    // resource name is an integer id, as MAKEINTRESOURCE passes it; the window
    // belongs to this process and is alive for the call.
    unsafe {
        let module = match GetModuleHandleW(PCWSTR::null()) {
            Ok(module) => module,
            Err(error) => {
                eprintln!("[lasterm] WARN: cannot find the executable's icon: {error}");
                return;
            }
        };
        let icon = match LoadImageW(
            Some(HINSTANCE(module.0)),
            PCWSTR(APP_ICON_RESOURCE as *const u16),
            IMAGE_ICON,
            GetSystemMetrics(SM_CXICON),
            GetSystemMetrics(SM_CYICON),
            LR_DEFAULTCOLOR,
        ) {
            Ok(icon) => icon,
            Err(error) => {
                eprintln!("[lasterm] WARN: cannot load the executable's icon: {error}");
                return;
            }
        };
        SendMessageW(
            HWND(handle.0 as *mut _),
            WM_SETICON,
            Some(WPARAM(ICON_BIG as usize)),
            Some(LPARAM(icon.0 as isize)),
        );
    }
}

#[cfg(not(windows))]
fn set_taskbar_icon<R: tauri::Runtime>(_window: &tauri::WebviewWindow<R>) {}

/// The tone the window was last told about, for the launch that comes before
/// the page can say it again.
#[expect(
    clippy::disallowed_methods,
    reason = "reads the non-protected window-tone preference"
)]
fn remembered_window_tone() -> bool {
    lasterm_config_dir()
        .ok()
        .and_then(|dir| std::fs::read_to_string(dir.join(WINDOW_TONE_FILE)).ok())
        .map(|value| value.trim() == "dark")
        .unwrap_or(false)
}

fn remember_window_tone(dark: bool) {
    let Ok(dir) = lasterm_config_dir() else {
        return;
    };
    #[expect(
        clippy::disallowed_methods,
        reason = "creates the non-protected window-tone preference directory"
    )]
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    let tone = if dark { "dark" } else { "light" };
    #[expect(
        clippy::disallowed_methods,
        reason = "writes the non-protected window-tone preference"
    )]
    let _ = std::fs::write(dir.join(WINDOW_TONE_FILE), tone);
}

/// Take the tone of the theme the page is showing.
///
/// Applied at once — no surface depends on it — and remembered, so the next
/// launch paints its material in the right tint before the page has loaded.
#[tauri::command]
fn apply_window_tone(app: tauri::AppHandle, dark: bool) -> Result<(), String> {
    remember_window_tone(dark);
    let Some(window) = app.get_webview_window("main") else {
        return Ok(());
    };
    set_window_tone(&window, dark);
    Ok(())
}

/// The background the window was last asked for, as the web client named it.
#[expect(
    clippy::disallowed_methods,
    reason = "reads the non-protected window-background preference"
)]
fn remembered_window_background() -> String {
    lasterm_config_dir()
        .ok()
        .and_then(|dir| std::fs::read_to_string(dir.join(WINDOW_BACKGROUND_FILE)).ok())
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| window_material::EFFECT_NONE.to_string())
}

/// Remember the background for the next launch, which is when a change of
/// surface takes effect.
fn remember_window_background(effect: &str) {
    let Ok(dir) = lasterm_config_dir() else {
        return;
    };
    #[expect(
        clippy::disallowed_methods,
        reason = "creates the directory of, and writes, the non-protected window-background preference"
    )]
    if let Err(error) = std::fs::create_dir_all(&dir)
        .and_then(|()| std::fs::write(dir.join(WINDOW_BACKGROUND_FILE), effect))
    {
        eprintln!("[lasterm] WARN: cannot remember the window background: {error}");
    }
}

/// What became of a background the web client asked for.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WindowBackgroundOutcome {
    /// The window wears it now.
    applied: bool,
    /// The window must be built for it, which happens at the next launch.
    needs_restart: bool,
}

/// Apply the native effect the web client resolved, or clear what is applied.
fn apply_window_effect<R: tauri::Runtime>(
    window: &tauri::WebviewWindow<R>,
    effect: &str,
) -> Result<(), String> {
    use tauri::utils::config::WindowEffectsConfig;
    use tauri::window::Effect;

    let native = match effect {
        "mica" => Some(Effect::Mica),
        "acrylic" => Some(Effect::Acrylic),
        "underWindowBackground" => Some(Effect::UnderWindowBackground),
        "sidebar" => Some(Effect::Sidebar),
        "hudWindow" => Some(Effect::HudWindow),
        _ => None,
    };

    window
        .set_effects(native.map(|native| WindowEffectsConfig {
            effects: vec![native],
            ..Default::default()
        }))
        .map_err(|error| error.to_string())?;

    // The material is only half of it: DWM paints it behind a client area the
    // window would otherwise fill.
    extend_frame_for_material(
        window,
        matches!(
            window_material::surface_for_host(effect),
            WindowSurface::Material
        ),
    );
    Ok(())
}

/// Take the background the web client resolved.
///
/// An effect the window's surface can carry is applied at once. One that needs
/// the other surface is remembered instead: `transparent` is settled when a
/// window is created, and rebuilding the window under a running app cost more
/// than it bought — so the change lands at the next launch.
#[tauri::command]
fn apply_window_background(
    app: tauri::AppHandle,
    effect: String,
) -> Result<WindowBackgroundOutcome, String> {
    remember_window_background(&effect);
    if window_material::needs_restart(&remembered_at_launch(), &effect, cfg!(windows)) {
        return Ok(WindowBackgroundOutcome {
            applied: false,
            needs_restart: true,
        });
    }

    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "the main window is unavailable".to_string())?;
    apply_window_effect(&window, &effect)?;
    Ok(WindowBackgroundOutcome {
        applied: true,
        needs_restart: false,
    })
}

/// The background this launch built its window for.
fn remembered_at_launch() -> String {
    WINDOW_BACKGROUND_AT_LAUNCH
        .get()
        .cloned()
        .unwrap_or_else(|| window_material::EFFECT_NONE.to_string())
}

/// Read once, before the window is built, and kept: the file may change under
/// a running app, but the window it built cannot.
static WINDOW_BACKGROUND_AT_LAUNCH: OnceLock<String> = OnceLock::new();

trait WindowStartupTarget {
    fn show(&self) -> Result<(), String>;
    fn focus(&self) -> Result<(), String>;
}

impl<R: tauri::Runtime> WindowStartupTarget for tauri::WebviewWindow<R> {
    fn show(&self) -> Result<(), String> {
        self.show().map_err(|error| error.to_string())
    }

    fn focus(&self) -> Result<(), String> {
        self.set_focus().map_err(|error| error.to_string())
    }
}

fn present_main_window_at_startup(
    window: Option<&impl WindowStartupTarget>,
) -> MainWindowStartupOutcome {
    let Some(window) = window else {
        return MainWindowStartupOutcome::Fatal("The main window is unavailable.".to_string());
    };

    if let Err(error) = window.show() {
        return MainWindowStartupOutcome::Fatal(format!(
            "The main window could not be shown: {error}"
        ));
    }

    MainWindowStartupOutcome::Shown {
        focus_error: window.focus().err(),
    }
}

impl<R: tauri::Runtime> WindowRaiseTarget for tauri::WebviewWindow<R> {
    fn label(&self) -> &str {
        self.label()
    }

    fn unminimize(&self) -> Result<(), String> {
        self.unminimize().map_err(|error| error.to_string())
    }

    fn show(&self) -> Result<(), String> {
        self.show().map_err(|error| error.to_string())
    }

    fn focus(&self) -> Result<(), String> {
        self.set_focus().map_err(|error| error.to_string())
    }
}

fn run_window_raise_actions(window: &impl WindowRaiseTarget) -> Result<(), String> {
    let label = window.label();
    let mut show_error = None;
    for (operation, result) in [
        ("unminimize", window.unminimize()),
        ("show", window.show()),
        ("focus", window.focus()),
    ] {
        if let Err(error) = result {
            eprintln!("[lasterm] WARN: cannot {operation} window {label}: {error}");
            if operation == "show" {
                show_error = Some(error);
            }
        }
    }

    show_error.map_or(Ok(()), |error| {
        Err(format!("cannot show window {label}: {error}"))
    })
}

fn raise_main_window(app: tauri::AppHandle) -> Result<(), String> {
    let main_thread_app = app.clone();
    run_after_main_thread_action(
        move |action| {
            app.run_on_main_thread(action)
                .map_err(|error| format!("cannot schedule the main-window raise: {error}"))
        },
        move || {
            let window = main_thread_app
                .get_webview_window("main")
                .ok_or_else(|| "the main window is unavailable".to_string())?;
            run_window_raise_actions(&window)
        },
    )
}

/// One `\n`-terminated message of at most `limit` bytes; `None` when the
/// stream ends first or the limit is reached without `\n`. No byte past the
/// limit is read: the listener reads a request with `INSTANCE_REQUEST_MAX_BYTES`,
/// a second start a reply with `INSTANCE_RAISE_MAX_BYTES`.
fn read_delimited_raise_message<S: Read>(
    stream: &mut S,
    limit: usize,
) -> std::io::Result<Option<Vec<u8>>> {
    let mut message = Vec::with_capacity(limit.min(INSTANCE_RAISE_MAX_BYTES));
    let mut byte = [0_u8; 1];
    while message.len() < limit {
        match stream.read(&mut byte) {
            Ok(0) => return Ok(None),
            Ok(_) => {
                message.push(byte[0]);
                if byte[0] == b'\n' {
                    return Ok(Some(message));
                }
            }
            Err(error) => return Err(error),
        }
    }
    Ok(None)
}

/// One connection to the raise endpoint: `raise-v1` or `open-v1 <path>`
/// (#1236), answered `ok` or `error` as `act` decides; anything else gets no
/// reply and no action.
fn handle_desktop_raise_connection<S, Act>(stream: &mut S, act: Act)
where
    S: Read + Write,
    Act: FnOnce(open_folder::InstanceRequest) -> bool,
{
    let Ok(Some(message)) =
        read_delimited_raise_message(stream, open_folder::INSTANCE_REQUEST_MAX_BYTES)
    else {
        return;
    };
    let Some(request) = open_folder::parse_instance_request(&message, INSTANCE_RAISE_REQUEST)
    else {
        return;
    };
    let reply = if act(request) {
        INSTANCE_RAISE_SUCCESS
    } else {
        INSTANCE_RAISE_FAILURE
    };
    let _ = stream.write_all(reply);
}

/// The primary's answer to a request on its endpoint.
fn respond_to_instance_request(
    app: &tauri::AppHandle,
    request: open_folder::InstanceRequest,
) -> bool {
    match request {
        open_folder::InstanceRequest::Raise => match raise_main_window(app.clone()) {
            Ok(()) => true,
            Err(error) => {
                eprintln!("[lasterm] desktop raise failed: {error}");
                false
            }
        },
        open_folder::InstanceRequest::Open(folder) => {
            let queue = app.state::<open_folder::OpenFolderQueue>();
            open_folder::answer_open(
                folder,
                &queue,
                folder_admission_open,
                || raise_main_window_on_screen(app.clone()),
                || tell_page_folders_wait(app),
            )
        }
    }
}

/// Whether the primary still takes folders: not once a quit or restart is
/// decided, until it is abandoned with the app running (#1236, C4). A quit or
/// restart the uploads defer ("when finished") counts as decided while it
/// waits, and until the coordinator has taken it over.
fn folder_admission_open() -> bool {
    let uploads_ending = uploads_shell().gate.pending().is_some()
        || UPLOADS_ENDINGS_IN_FLIGHT.load(Ordering::SeqCst) > 0;
    quit_coordinator()
        .lock()
        .map(|coordinator| {
            folder_admission(
                QUIT_DECIDED.load(Ordering::SeqCst),
                uploads_ending,
                &coordinator,
            )
        })
        .unwrap_or(false)
}

fn folder_admission(
    quit_decided: bool,
    uploads_ending: bool,
    coordinator: &QuitCoordinator,
) -> bool {
    !quit_decided && !uploads_ending && coordinator.admits_folders()
}

/// Endings the uploads gave up and that are still being handed to the quit
/// coordinator (or to the restart): folders stay refused across the handover.
static UPLOADS_ENDINGS_IN_FLIGHT: AtomicUsize = AtomicUsize::new(0);

/// Tells the page folders wait, now and every 2 s while they do.
fn tell_page_folders_wait(app: &tauri::AppHandle) {
    let emit = |app: &tauri::AppHandle| {
        if let Err(error) = app.emit_to("main", open_folder::OPEN_FOLDER_EVENT, ()) {
            eprintln!("[lasterm] cannot tell the page a folder waits: {error}");
        }
    };
    let queue = app.state::<open_folder::OpenFolderQueue>();
    open_folder::tell_folders_wait(
        &queue,
        || emit(app),
        || {
            let app = app.clone();
            std::thread::spawn(move || {
                let queue = app.state::<open_folder::OpenFolderQueue>();
                open_folder::reemit_while_queued(&queue, || emit(&app), std::thread::sleep);
            });
        },
    );
}

/// The raise, for a folder: it counts only when the window ends visible and
/// not minimized (#1236).
fn raise_main_window_on_screen(app: tauri::AppHandle) -> Result<(), String> {
    let main_thread_app = app.clone();
    run_after_main_thread_action(
        move |action| {
            app.run_on_main_thread(action)
                .map_err(|error| format!("cannot schedule the main-window raise: {error}"))
        },
        move || {
            let window = main_thread_app
                .get_webview_window("main")
                .ok_or_else(|| "the main window is unavailable".to_string())?;
            raise_window_on_screen(&window, || window.on_screen())
        },
    )
}

/// Raises `window`, and counts it raised only once it is visible and not
/// minimized: a `show` that succeeds on a window left minimized is a failure.
fn raise_window_on_screen(
    window: &impl WindowRaiseTarget,
    on_screen: impl FnOnce() -> Result<bool, String>,
) -> Result<(), String> {
    run_window_raise_actions(window)?;
    if on_screen()? {
        Ok(())
    } else {
        Err("the main window is not on screen after the raise".to_string())
    }
}

#[cfg(unix)]
fn request_desktop_raise(endpoint: &DesktopRaiseEndpoint) -> RaiseRequestResult {
    let mut stream = match UnixStream::connect(&endpoint.path) {
        Ok(stream) => stream,
        Err(_) => return RaiseRequestResult::Unanswered,
    };
    if stream
        .set_read_timeout(Some(INSTANCE_RAISE_TIMEOUT))
        .is_err()
        || stream
            .set_write_timeout(Some(INSTANCE_RAISE_TIMEOUT))
            .is_err()
        || stream.write_all(INSTANCE_RAISE_REQUEST).is_err()
        || stream.shutdown(std::net::Shutdown::Write).is_err()
    {
        return RaiseRequestResult::Unanswered;
    }
    match read_delimited_raise_message(&mut stream, INSTANCE_RAISE_MAX_BYTES) {
        Ok(Some(reply)) if reply == INSTANCE_RAISE_SUCCESS => RaiseRequestResult::Raised,
        Ok(Some(reply)) if reply == INSTANCE_RAISE_FAILURE => RaiseRequestResult::Failed,
        _ => RaiseRequestResult::Unanswered,
    }
}

#[cfg(unix)]
fn bind_desktop_raise_socket(path: &Path) -> Result<UnixListener, String> {
    #[expect(
        clippy::disallowed_methods,
        reason = "removes a stale Unix desktop-raise socket before binding, not a protected file"
    )]
    match std::fs::remove_file(path) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            return Err(format!(
                "cannot remove stale desktop raise socket {}: {error}",
                path.display()
            ))
        }
    }
    UnixListener::bind(path).map_err(|error| {
        format!(
            "cannot bind desktop raise socket {}: {error}",
            path.display()
        )
    })
}

#[cfg(unix)]
fn start_desktop_raise_listener(
    app: tauri::AppHandle,
    endpoint: &DesktopRaiseEndpoint,
) -> Result<DesktopRaiseListener, String> {
    let listener = bind_desktop_raise_socket(&endpoint.path)?;
    listener
        .set_nonblocking(true)
        .map_err(|error| format!("cannot configure desktop raise listener: {error}"))?;
    let stop = Arc::new(AtomicBool::new(false));
    let thread_stop = stop.clone();
    std::thread::spawn({
        let endpoint = endpoint.clone();
        move || {
            while !thread_stop.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let _ = stream.set_read_timeout(Some(INSTANCE_RAISE_TIMEOUT));
                        let _ = stream.set_write_timeout(Some(INSTANCE_RAISE_TIMEOUT));
                        let request_app = app.clone();
                        handle_desktop_raise_connection(&mut stream, move |request| {
                            respond_to_instance_request(&request_app, request)
                        });
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(25));
                    }
                    Err(error) => {
                        eprintln!(
                            "[lasterm] desktop raise listener {} stopped: {error}",
                            endpoint.path.display()
                        );
                        break;
                    }
                }
            }
        }
    });
    Ok(DesktopRaiseListener {
        stop,
        path: endpoint.path.clone(),
    })
}

#[cfg(windows)]
fn create_desktop_raise_pipe(name: &str) -> std::io::Result<std::fs::File> {
    use std::os::windows::io::FromRawHandle;
    use windows_sys::Win32::Foundation::{LocalFree, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::Security::Authorization::{
        ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
    };
    use windows_sys::Win32::Security::{PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES};
    use windows_sys::Win32::Storage::FileSystem::PIPE_ACCESS_DUPLEX;
    use windows_sys::Win32::System::Pipes::{
        CreateNamedPipeW, PIPE_READMODE_BYTE, PIPE_TYPE_BYTE, PIPE_UNLIMITED_INSTANCES, PIPE_WAIT,
    };

    // Only the creating user may connect. The pipe namespace is global, so a
    // user-scoped name alone would not be a sufficient boundary.
    let sddl: Vec<u16> = "D:(A;;GA;;;OW)\0".encode_utf16().collect();
    let mut descriptor: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
    if unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl.as_ptr(),
            SDDL_REVISION_1,
            &mut descriptor,
            std::ptr::null_mut(),
        )
    } == 0
    {
        return Err(std::io::Error::last_os_error());
    }
    struct Descriptor(PSECURITY_DESCRIPTOR);
    impl Drop for Descriptor {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { LocalFree(self.0.cast()) };
            }
        }
    }
    let _descriptor = Descriptor(descriptor);
    let attributes = SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: descriptor,
        bInheritHandle: 0,
    };
    let name: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
    let handle = unsafe {
        CreateNamedPipeW(
            name.as_ptr(),
            PIPE_ACCESS_DUPLEX,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
            PIPE_UNLIMITED_INSTANCES,
            // Room for a whole `open-v1` request (#1236).
            open_folder::INSTANCE_REQUEST_MAX_BYTES as u32,
            open_folder::INSTANCE_REQUEST_MAX_BYTES as u32,
            0,
            &attributes,
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return Err(std::io::Error::last_os_error());
    }
    Ok(unsafe { std::fs::File::from_raw_handle(handle) })
}

#[cfg(windows)]
struct WindowsPipeReader<'a> {
    stream: &'a std::fs::File,
    deadline: Instant,
}

#[cfg(windows)]
impl Read for WindowsPipeReader<'_> {
    fn read(&mut self, buffer: &mut [u8]) -> Result<usize, std::io::Error> {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::System::Pipes::PeekNamedPipe;

        if buffer.is_empty() {
            return Ok(0);
        }
        loop {
            let mut available = 0;
            let ok = unsafe {
                PeekNamedPipe(
                    self.stream.as_raw_handle(),
                    std::ptr::null_mut(),
                    0,
                    std::ptr::null_mut(),
                    &mut available,
                    std::ptr::null_mut(),
                )
            };
            if ok == 0 {
                return Err(std::io::Error::last_os_error());
            }
            if available > 0 {
                let mut stream = self.stream;
                return stream.read(&mut buffer[..1]);
            }
            if Instant::now() >= self.deadline {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::TimedOut,
                    "timed out waiting for a desktop raise message",
                ));
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}

#[cfg(windows)]
impl Write for WindowsPipeReader<'_> {
    fn write(&mut self, buffer: &[u8]) -> Result<usize, std::io::Error> {
        let mut stream = self.stream;
        stream.write(buffer)
    }

    fn flush(&mut self) -> Result<(), std::io::Error> {
        let mut stream = self.stream;
        stream.flush()
    }
}

#[cfg(windows)]
fn read_windows_pipe_message(stream: &std::fs::File) -> Result<Option<Vec<u8>>, std::io::Error> {
    let mut reader = WindowsPipeReader {
        stream,
        deadline: Instant::now() + INSTANCE_RAISE_TIMEOUT,
    };
    read_delimited_raise_message(&mut reader, INSTANCE_RAISE_MAX_BYTES)
}

#[cfg(windows)]
fn request_desktop_raise(endpoint: &DesktopRaiseEndpoint) -> RaiseRequestResult {
    use std::os::windows::io::FromRawHandle;
    use windows_sys::Win32::Foundation::{GENERIC_READ, GENERIC_WRITE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::Storage::FileSystem::{CreateFileW, FlushFileBuffers, OPEN_EXISTING};
    use windows_sys::Win32::System::Pipes::WaitNamedPipeW;

    let name: Vec<u16> = endpoint.pipe_name.encode_utf16().chain(Some(0)).collect();
    if unsafe { WaitNamedPipeW(name.as_ptr(), INSTANCE_RAISE_TIMEOUT.as_millis() as u32) } == 0 {
        return RaiseRequestResult::Unanswered;
    }
    #[expect(
        clippy::disallowed_methods,
        reason = "opens the Windows named pipe, not a filesystem object"
    )]
    let handle = unsafe {
        CreateFileW(
            name.as_ptr(),
            GENERIC_READ | GENERIC_WRITE,
            0,
            std::ptr::null(),
            OPEN_EXISTING,
            0,
            std::ptr::null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return RaiseRequestResult::Unanswered;
    }
    let mut stream = unsafe { std::fs::File::from_raw_handle(handle) };
    if stream.write_all(INSTANCE_RAISE_REQUEST).is_err()
        || unsafe { FlushFileBuffers(std::os::windows::io::AsRawHandle::as_raw_handle(&stream)) }
            == 0
    {
        return RaiseRequestResult::Unanswered;
    }
    match read_windows_pipe_message(&stream) {
        Ok(Some(reply)) if reply == INSTANCE_RAISE_SUCCESS => RaiseRequestResult::Raised,
        Ok(Some(reply)) if reply == INSTANCE_RAISE_FAILURE => RaiseRequestResult::Failed,
        _ => RaiseRequestResult::Unanswered,
    }
}

#[cfg(windows)]
fn start_desktop_raise_listener(
    app: tauri::AppHandle,
    endpoint: &DesktopRaiseEndpoint,
) -> Result<DesktopRaiseListener, String> {
    Ok(serve_desktop_endpoint(endpoint, move |request| {
        respond_to_instance_request(&app, request)
    }))
}

/// Answers each connection to the endpoint's pipe, on a thread of its own, as
/// `act` decides.
#[cfg(windows)]
fn serve_desktop_endpoint<Act>(endpoint: &DesktopRaiseEndpoint, act: Act) -> DesktopRaiseListener
where
    Act: Fn(open_folder::InstanceRequest) -> bool + Clone + Send + 'static,
{
    let stop = Arc::new(AtomicBool::new(false));
    let thread_stop = stop.clone();
    let pipe_name = endpoint.pipe_name.clone();
    std::thread::spawn(move || {
        while !thread_stop.load(Ordering::Relaxed) {
            let stream = match create_desktop_raise_pipe(&pipe_name) {
                Ok(stream) => stream,
                Err(error) => {
                    eprintln!("[lasterm] cannot create desktop raise pipe {pipe_name}: {error}");
                    break;
                }
            };
            use std::os::windows::io::AsRawHandle;
            use windows_sys::Win32::Foundation::ERROR_PIPE_CONNECTED;
            use windows_sys::Win32::System::Pipes::ConnectNamedPipe;
            let connected =
                unsafe { ConnectNamedPipe(stream.as_raw_handle(), std::ptr::null_mut()) };
            if connected == 0
                && std::io::Error::last_os_error().raw_os_error()
                    != Some(ERROR_PIPE_CONNECTED as i32)
            {
                continue;
            }
            let act = act.clone();
            std::thread::spawn(move || {
                let mut stream = WindowsPipeReader {
                    stream: &stream,
                    deadline: Instant::now() + INSTANCE_RAISE_TIMEOUT,
                };
                handle_desktop_raise_connection(&mut stream, act);
            });
        }
    });
    DesktopRaiseListener { stop }
}

fn native_locale<R: tauri::Runtime>(app: &impl Manager<R>) -> &'static str {
    app.try_state::<display_language::DisplayLanguage>()
        .map_or(messages::ENGLISH, |language| language.locale())
}

#[derive(Clone)]
struct HubQuitTarget {
    pid: u32,
    instance_id: String,
}

/// A quit is longer lived than the gesture which began it. Keeping its identity
/// here prevents a cancelled presentation or an old network callback from
/// completing a newer (or no longer active) attempt.
#[derive(Debug, PartialEq, Eq)]
enum QuitAttemptState {
    Requested {
        force: bool,
    },
    WaitingForNativeConsent,
    /// The hub took the quit, or may have; `diagnostic` is what it said of the
    /// agent's stop when that was not confirmed.
    ConfirmingHubGone {
        diagnostic: Option<String>,
    },
}

#[derive(Debug, PartialEq, Eq)]
struct QuitAttempt {
    id: u64,
    state: QuitAttemptState,
}

#[derive(Default)]
struct QuitCoordinator {
    next_id: u64,
    active: Option<QuitAttempt>,
    /// Set once an attempt ends in leaving (the final dialog may still be
    /// open); never cleared: the app is on its way out.
    exit_decided: bool,
}

enum QuitStart {
    Started(u64),
    InProgress,
}

enum QuitRequestResult {
    Committed {
        target: HubQuitTarget,
        diagnostic: Option<String>,
    },
    Conflict(Option<usize>),
    Unobserved(HubQuitTarget),
    Failed(String),
}

enum QuitAction {
    AskNative {
        others: Option<usize>,
    },
    SendForced {
        attempt_id: u64,
    },
    Observe {
        attempt_id: u64,
        target: HubQuitTarget,
        diagnostic: Option<String>,
    },
    Exit,
    ExitWithDiagnostic(String),
    /// The hub was asked to quit and may have, but that it did could not be
    /// confirmed: say why, then leave (#872).
    ExitUnconfirmed(String),
    Failed(String),
    Ignore,
}

impl QuitCoordinator {
    /// A quit is under way: the hub was asked, or its answer is being acted on.
    fn in_progress(&self) -> bool {
        self.active.is_some()
    }

    /// Whether a folder from File Explorer may still be accepted (#1236): no
    /// quit under way, and none that has decided to leave.
    fn admits_folders(&self) -> bool {
        self.active.is_none() && !self.exit_decided
    }

    fn begin(&mut self) -> QuitStart {
        if self.active.is_some() {
            return QuitStart::InProgress;
        }
        self.next_id += 1;
        let id = self.next_id;
        self.active = Some(QuitAttempt {
            id,
            state: QuitAttemptState::Requested { force: false },
        });
        QuitStart::Started(id)
    }

    fn request_finished(&mut self, id: u64, force: bool, result: QuitRequestResult) -> QuitAction {
        let Some(attempt) = self.active.as_mut() else {
            return QuitAction::Ignore;
        };
        if attempt.id != id
            || !matches!(attempt.state, QuitAttemptState::Requested { force: expected } if expected == force)
        {
            return QuitAction::Ignore;
        }

        match result {
            QuitRequestResult::Conflict(others) if !force => {
                attempt.state = QuitAttemptState::WaitingForNativeConsent;
                QuitAction::AskNative { others }
            }
            QuitRequestResult::Conflict(_) => {
                self.active = None;
                QuitAction::Failed("Quit was refused again; nothing was stopped.".to_string())
            }
            QuitRequestResult::Committed { target, diagnostic } => {
                attempt.state = QuitAttemptState::ConfirmingHubGone {
                    diagnostic: diagnostic.clone(),
                };
                QuitAction::Observe {
                    attempt_id: id,
                    target,
                    diagnostic,
                }
            }
            QuitRequestResult::Unobserved(target) => {
                attempt.state = QuitAttemptState::ConfirmingHubGone { diagnostic: None };
                QuitAction::Observe {
                    attempt_id: id,
                    target,
                    diagnostic: None,
                }
            }
            QuitRequestResult::Failed(message) => {
                self.active = None;
                QuitAction::Failed(message)
            }
        }
    }

    fn resolve_native_consent(&mut self, confirmed: bool) -> QuitAction {
        let Some(attempt) = self.active.as_mut() else {
            return QuitAction::Ignore;
        };
        if !matches!(attempt.state, QuitAttemptState::WaitingForNativeConsent) {
            return QuitAction::Ignore;
        }
        if !confirmed {
            // A refusal ends this attempt. Any callback which carries its id is
            // stale from this point on and therefore cannot exit the app.
            self.active = None;
            return QuitAction::Ignore;
        }
        attempt.state = QuitAttemptState::Requested { force: true };
        QuitAction::SendForced {
            attempt_id: attempt.id,
        }
    }

    fn observation_finished(
        &mut self,
        id: u64,
        observed: Result<(), String>,
        diagnostic: Option<String>,
    ) -> QuitAction {
        let Some(attempt) = self.active.as_ref() else {
            return QuitAction::Ignore;
        };
        if attempt.id != id || !matches!(attempt.state, QuitAttemptState::ConfirmingHubGone { .. })
        {
            return QuitAction::Ignore;
        }
        self.active = None;
        self.exit_decided = true;
        match observed {
            Ok(()) => diagnostic.map_or(QuitAction::Exit, QuitAction::ExitWithDiagnostic),
            // The hub took the quit, or may have: its agent and terminals are
            // ending. Staying would keep a window on a hub that is going, with
            // nothing left to do there but kill it (#872).
            Err(message) => QuitAction::ExitUnconfirmed(message),
        }
    }

    /// The hub this desktop launched has exited (#872). A quit under way has
    /// nothing left to wait for, whether the hub answered or not, and whatever
    /// its exit code or its runtime record say: the app leaves now, saying what
    /// the hub said of the agent if it said anything. A late answer or
    /// observation then belongs to no attempt and is ignored.
    // Under `tauri dev` no sidecar is launched, so no hub exit is ever seen.
    #[cfg_attr(dev, allow(dead_code))]
    fn hub_exited(&mut self) -> QuitAction {
        let state = self.active.take().map(|attempt| attempt.state);
        if state.is_some() {
            self.exit_decided = true;
        }
        match state {
            None => QuitAction::Ignore,
            Some(QuitAttemptState::ConfirmingHubGone {
                diagnostic: Some(diagnostic),
            }) => QuitAction::ExitWithDiagnostic(diagnostic),
            Some(_) => QuitAction::Exit,
        }
    }
}

fn quit_coordinator() -> &'static Mutex<QuitCoordinator> {
    QUIT_COORDINATOR.get_or_init(|| Mutex::new(QuitCoordinator::default()))
}

/// A native close is never owned by the webview. The webview may render the
/// choice, but acknowledgement and expiry are native so a dead renderer cannot
/// permanently hold the close gesture.
#[derive(Debug, PartialEq, Eq)]
enum WindowCloseState {
    WaitingForPresentation,
    WaitingForAnswer,
}

#[derive(Default)]
struct WindowCloseCoordinator {
    next_id: u64,
    active: Option<(u64, WindowCloseState)>,
}

enum WindowCloseStart {
    Started(u64),
    InProgress,
}

impl WindowCloseCoordinator {
    fn begin(&mut self) -> WindowCloseStart {
        if self.active.is_some() {
            return WindowCloseStart::InProgress;
        }
        self.next_id += 1;
        let id = self.next_id;
        self.active = Some((id, WindowCloseState::WaitingForPresentation));
        WindowCloseStart::Started(id)
    }

    fn acknowledged(&mut self, id: u64) -> bool {
        let Some((active_id, state)) = self.active.as_mut() else {
            return false;
        };
        if *active_id != id || *state != WindowCloseState::WaitingForPresentation {
            return false;
        }
        *state = WindowCloseState::WaitingForAnswer;
        true
    }

    /// Returns true only when the presentation was never acknowledged, so the
    /// native fallback must be shown. An unanswered acknowledged presentation
    /// simply expires, making a later gesture startable again.
    fn timed_out(&mut self, id: u64) -> bool {
        let Some((active_id, state)) = self.active.as_ref() else {
            return false;
        };
        if *active_id != id {
            return false;
        }
        let unacknowledged = *state == WindowCloseState::WaitingForPresentation;
        if unacknowledged {
            self.active = None;
        }
        unacknowledged
    }

    fn answer_timed_out(&mut self, id: u64) -> bool {
        let Some((active_id, state)) = self.active.as_ref() else {
            return false;
        };
        if *active_id != id || *state != WindowCloseState::WaitingForAnswer {
            return false;
        }
        self.active = None;
        true
    }

    fn answer(&mut self, id: u64) -> bool {
        let Some((active_id, state)) = self.active.as_ref() else {
            return false;
        };
        if *active_id != id || *state != WindowCloseState::WaitingForAnswer {
            return false;
        }
        self.active = None;
        true
    }
}

fn window_close_coordinator() -> &'static Mutex<WindowCloseCoordinator> {
    WINDOW_CLOSE_COORDINATOR.get_or_init(|| Mutex::new(WindowCloseCoordinator::default()))
}

#[derive(Clone, Serialize)]
struct WindowCloseRequest {
    #[serde(rename = "attemptId")]
    attempt_id: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum WindowCloseChoice {
    Quit,
    Tray,
}

/// Locates the per-user Lasterm configuration directory.
fn lasterm_config_dir() -> Result<PathBuf, String> {
    #[cfg(target_os = "windows")]
    {
        windows_lasterm_config_dir_for_environment(
            std::env::var_os("APPDATA").as_deref(),
            channel::base_name(),
        )
    }
    #[cfg(not(target_os = "windows"))]
    {
        unix_lasterm_config_dir_for_environment(
            std::env::var_os("XDG_CONFIG_HOME").as_deref(),
            std::env::var_os("HOME").as_deref(),
            channel::base_name(),
        )
    }
}

#[cfg(any(target_os = "windows", test))]
fn windows_lasterm_config_dir_for_environment(
    app_data: Option<&std::ffi::OsStr>,
    base: &str,
) -> Result<PathBuf, String> {
    let config_dir = app_data
        .filter(|directory| !directory.is_empty())
        .map(PathBuf::from)
        .ok_or_else(|| "APPDATA is absent or empty".to_string())?;
    if !config_dir.is_absolute() {
        return Err(format!(
            "refusing desktop configuration directory from APPDATA={}: the value must be absolute",
            config_dir.display()
        ));
    }

    Ok(config_dir.join(base))
}

#[cfg(not(target_os = "windows"))]
fn unix_lasterm_config_dir_for_environment(
    xdg_config_home: Option<&std::ffi::OsStr>,
    home: Option<&std::ffi::OsStr>,
    base: &str,
) -> Result<PathBuf, String> {
    // "All paths set in these environment variables must be absolute. If an
    // implementation encounters a relative path in any of these variables it
    // should consider the path invalid and ignore it."
    xdg_config_home
        .filter(|directory| Path::new(directory).is_absolute())
        .map(PathBuf::from)
        .or_else(|| {
            home.filter(|directory| Path::new(directory).is_absolute())
                .map(PathBuf::from)
                .map(|home| home.join(".config"))
        })
        .map(|config_dir| config_dir.join(base))
        .ok_or_else(|| "cannot determine the home directory".to_string())
}

/// Resolves the hub config directory and reads the auth token from auth.json.
/// Returns `Some(token)` only if the token is a valid 64-char lowercase hex string.
fn read_hub_auth_token() -> Result<Option<String>, String> {
    read_hub_auth_token_from_config_dir(lasterm_config_dir())
}

fn read_hub_auth_token_from_config_dir(
    config_dir: Result<PathBuf, String>,
) -> Result<Option<String>, String> {
    Ok(read_hub_auth_token_at(&config_dir?))
}

fn read_hub_auth_token_at(config_dir: &Path) -> Option<String> {
    eprintln!(
        "[lasterm] checking auth.json at: {}",
        config_dir.join("auth.json").display()
    );
    hub_auth_token_in(config_dir).unwrap_or_else(|error| {
        eprintln!("[lasterm] auto-auth: {error}");
        None
    })
}

/// The same without a line in the log, for what reads it with each request.
fn hub_auth_token_in(config_dir: &Path) -> Result<Option<String>, String> {
    // auth.json carries the hub bearer token.  It follows the same protected
    // descriptor walk as runtime.json and the pin store.
    let Some(contents) = read_protected_file(&config_dir.join("auth.json"))? else {
        return Ok(None);
    };
    let token = serde_json::from_str::<serde_json::Value>(&contents)
        .ok()
        .and_then(|parsed| Some(parsed.get("token")?.as_str()?.to_string()));

    // Only inject if it looks like a valid 64-char lowercase hex string
    Ok(token.filter(|token| {
        token.len() == 64 && token.chars().all(|c| matches!(c, 'a'..='f' | '0'..='9'))
    }))
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum CloseBehavior {
    Ask,
    #[serde(alias = "tray")]
    Hide,
    Quit,
}

#[derive(Deserialize, Serialize)]
struct CloseBehaviorConfig {
    #[serde(rename = "closeBehavior")]
    close_behavior: CloseBehavior,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum CloseBehaviorConfigState {
    Missing,
    Stored(CloseBehavior),
    Unreadable,
}

fn close_behavior_command_result(state: CloseBehaviorConfigState) -> Result<CloseBehavior, String> {
    match state {
        CloseBehaviorConfigState::Stored(behavior) => Ok(behavior),
        CloseBehaviorConfigState::Missing => Ok(CloseBehavior::Ask),
        CloseBehaviorConfigState::Unreadable => Err("failed to read close preference".to_string()),
    }
}

fn close_behavior_config_path() -> Result<PathBuf, String> {
    Ok(lasterm_config_dir()?.join("close-behavior.json"))
}

fn read_close_behavior_from_path(path: &std::path::Path) -> CloseBehaviorConfigState {
    #[expect(
        clippy::disallowed_methods,
        reason = "reads the non-protected close-behavior preference"
    )]
    let contents = match std::fs::read_to_string(path) {
        Ok(contents) => contents,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return CloseBehaviorConfigState::Missing;
        }
        Err(_) => return CloseBehaviorConfigState::Unreadable,
    };

    match serde_json::from_str::<CloseBehaviorConfig>(&contents) {
        Ok(config) => CloseBehaviorConfigState::Stored(config.close_behavior),
        Err(_) => CloseBehaviorConfigState::Unreadable,
    }
}

fn read_close_behavior() -> CloseBehaviorConfigState {
    let path = match close_behavior_config_path() {
        Ok(path) => path,
        Err(_) => return CloseBehaviorConfigState::Unreadable,
    };
    read_close_behavior_from_path(&path)
}

#[expect(
    clippy::disallowed_methods,
    reason = "replaces the non-protected close-behavior preference"
)]
fn write_close_behavior_to_path(
    path: &std::path::Path,
    behavior: CloseBehavior,
) -> Result<(), String> {
    write_close_behavior_to_path_with_replace(path, behavior, |source, target| {
        std::fs::rename(source, target)
    })
}

fn write_close_behavior_to_path_with_replace<F>(
    path: &std::path::Path,
    behavior: CloseBehavior,
    replace: F,
) -> Result<(), String>
where
    F: FnOnce(&std::path::Path, &std::path::Path) -> std::io::Result<()>,
{
    let contents = serde_json::to_string(&CloseBehaviorConfig {
        close_behavior: behavior,
    })
    .map_err(|error| format!("failed to serialize close preference: {error}"))?;
    write_preference_file_with_replace(path, contents.as_bytes(), "close preference", replace)
}

/// Replace a desktop preference file (`close-behavior.json`,
/// `desktop-updates.json`) atomically: written to a temporary file beside it,
/// flushed, then renamed over it by `replace`. `what` names it in errors.
pub(crate) fn write_preference_file_with_replace<F>(
    path: &std::path::Path,
    contents: &[u8],
    what: &str,
    replace: F,
) -> Result<(), String>
where
    F: FnOnce(&std::path::Path, &std::path::Path) -> std::io::Result<()>,
{
    let parent = path
        .parent()
        .ok_or_else(|| format!("{what} path has no parent directory"))?;
    #[expect(
        clippy::disallowed_methods,
        reason = "creates the non-protected desktop preference directory"
    )]
    std::fs::create_dir_all(parent)
        .map_err(|error| format!("failed to create {what} directory: {error}"))?;
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| format!("{what} path has no file name"))?;

    #[expect(
        clippy::disallowed_methods,
        reason = "creates a non-protected desktop preference temporary file"
    )]
    let (mut temp_file, temp_path) = (0..32)
        .find_map(|_| {
            let suffix = CLOSE_BEHAVIOR_TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
            let candidate = parent.join(format!(
                ".{file_name}.{}.{}.tmp",
                std::process::id(),
                suffix
            ));
            match std::fs::OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(&candidate)
            {
                Ok(file) => Some(Ok((file, candidate))),
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => None,
                Err(error) => Some(Err(format!(
                    "failed to create {what} temporary file: {error}"
                ))),
            }
        })
        .ok_or_else(|| format!("failed to allocate {what} temporary file"))??;

    let write_result = (|| -> Result<(), String> {
        temp_file
            .write_all(contents)
            .map_err(|error| format!("failed to write {what}: {error}"))?;
        #[cfg(unix)]
        temp_file
            .set_permissions(std::fs::Permissions::from_mode(0o600))
            .map_err(|error| format!("failed to set {what} permissions: {error}"))?;
        temp_file
            .sync_all()
            .map_err(|error| format!("failed to flush {what}: {error}"))
    })();
    drop(temp_file);

    let result = write_result.and_then(|()| {
        replace(&temp_path, path).map_err(|error| format!("failed to replace {what}: {error}"))
    });
    if result.is_err() {
        #[expect(
            clippy::disallowed_methods,
            reason = "cleans a non-protected desktop preference temporary file"
        )]
        let _ = std::fs::remove_file(&temp_path);
    }
    result
}

#[tauri::command]
fn get_close_behavior() -> Result<CloseBehavior, String> {
    close_behavior_command_result(read_close_behavior())
}

#[tauri::command]
fn set_close_behavior(behavior: CloseBehavior) -> Result<(), String> {
    let path = close_behavior_config_path()?;
    write_close_behavior_to_path(&path, behavior)
}

/// Locates the lasterm state directory:
/// - Linux/macOS: $XDG_STATE_HOME/lasterm or ~/.local/state/lasterm
/// - Windows: %LOCALAPPDATA%\lasterm
fn get_state_dir() -> Result<std::path::PathBuf, String> {
    #[cfg(target_os = "windows")]
    {
        windows_lasterm_state_dir_for_environment(
            std::env::var_os("LOCALAPPDATA").as_deref(),
            channel::base_name(),
        )
    }
    #[cfg(not(target_os = "windows"))]
    {
        unix_lasterm_state_dir_for_environment(
            std::env::var_os("XDG_STATE_HOME").as_deref(),
            std::env::var_os("HOME").as_deref(),
            channel::base_name(),
        )
    }
}

#[cfg(any(target_os = "windows", test))]
fn windows_lasterm_state_dir_for_environment(
    local_app_data: Option<&std::ffi::OsStr>,
    base: &str,
) -> Result<PathBuf, String> {
    let state_dir = local_app_data
        .filter(|directory| !directory.is_empty())
        .map(PathBuf::from)
        .ok_or_else(|| "LOCALAPPDATA is absent or empty".to_string())?;
    if !state_dir.is_absolute() {
        return Err(format!(
            "refusing hub state directory from LOCALAPPDATA={}: the value must be absolute",
            state_dir.display()
        ));
    }

    Ok(state_dir.join(base))
}

#[cfg(not(target_os = "windows"))]
fn unix_lasterm_state_dir_for_environment(
    xdg_state_home: Option<&std::ffi::OsStr>,
    home: Option<&std::ffi::OsStr>,
    base: &str,
) -> Result<PathBuf, String> {
    // "All paths set in these environment variables must be absolute. If an
    // implementation encounters a relative path in any of these variables it
    // should consider the path invalid and ignore it."
    xdg_state_home
        .filter(|directory| Path::new(directory).is_absolute())
        .map(PathBuf::from)
        .or_else(|| {
            home.filter(|directory| Path::new(directory).is_absolute())
                .map(PathBuf::from)
                .map(|home| home.join(".local").join("state"))
        })
        .map(|state_dir| state_dir.join(base))
        .ok_or_else(|| "cannot determine the home directory".to_string())
}

/// Mirrors the hub CLI's three-way runtime observation: absence, a usable
/// record, and every failure to read or parse it are deliberately distinct.
fn load_runtime_info() -> RuntimeLoadResult {
    let state_dir = match get_state_dir() {
        Ok(state_dir) => state_dir,
        Err(error) => return RuntimeLoadResult::Unreadable(error),
    };
    load_runtime_info_at(&state_dir.join("runtime.json"))
}

/// `runtime.json` is discovery, but it can authorise a first pin in the dev /
/// externally launched path. Read it only through this owner-and-mode checked
/// open, never through a path-following convenience read.
fn load_runtime_info_at(runtime_path: &Path) -> RuntimeLoadResult {
    let contents = match read_protected_file(runtime_path) {
        Ok(Some(contents)) => contents,
        Ok(None) => return RuntimeLoadResult::Absent,
        Err(error) => return RuntimeLoadResult::Unreadable(error),
    };
    match serde_json::from_str(&contents) {
        Ok(runtime) => RuntimeLoadResult::Present(runtime),
        Err(error) => RuntimeLoadResult::Unreadable(error.to_string()),
    }
}

#[cfg(unix)]
fn read_protected_file(path: &Path) -> Result<Option<String>, String> {
    let (parent, leaf) = lasterm_protected_fs::open_parent(path).map_err(|error| {
        format!(
            "refusing protected file {} because its parent cannot be inspected: {error}",
            path.display(),
        )
    })?;
    let parent_metadata = parent
        .metadata()
        .map_err(|error| format!("refusing protected file parent metadata: {error}"))?;
    validate_runtime_dir(path.parent().unwrap_or(path), &parent_metadata)?;
    let mut file = match parent.open_existing(&leaf) {
        Ok(Some(file)) => file,
        Ok(None) => return Ok(None),
        Err(error) => return Err(format!("refusing protected file: {error}")),
    };
    let metadata = file
        .metadata()
        .map_err(|error| format!("refusing protected file metadata: {error}"))?;
    if !metadata.is_file() {
        return Err("refusing protected path that is not a regular file".to_string());
    }
    let current_user = unsafe { libc::geteuid() };
    if metadata.uid() != current_user {
        return Err("protected file is not owned by the current user".to_string());
    }
    if metadata.mode() & 0o077 != 0 {
        return Err("protected file grants group or other permissions".to_string());
    }
    let mut contents = String::new();
    file.read_to_string(&mut contents)
        .map_err(|error| format!("cannot read protected file: {error}"))?;
    Ok(Some(contents))
}

fn hub_pin_store_path() -> Result<PathBuf, String> {
    dirs::data_local_dir()
        .map(|path| hub_pin_store_path_in(&path, channel::base_name()))
        .ok_or_else(|| "failed to resolve the desktop pin-store directory".to_string())
}

/// The pin store under `data_local`, in the channel's directory (#1084).
fn hub_pin_store_path_in(data_local: &Path, base: &str) -> PathBuf {
    // Keep the authority under its own 0700 leaf, not beside hub.log: the
    // log directory is intentionally ordinary application storage.
    data_local
        .join(base)
        .join("identity")
        .join(HUB_PIN_STORE_FILE)
}

/// The directory the hub's log goes to under `data_local`, the channel's (#1084).
#[cfg_attr(dev, allow(dead_code))]
fn hub_log_dir_in(data_local: &Path, base: &str) -> PathBuf {
    data_local.join(base)
}

/// What the desktop passes its hub: stop with this process (#188), and refuse
/// unless it is a hub of this build's channel (#1084).
#[cfg_attr(dev, allow(dead_code))]
fn hub_start_args(channel: channel::Channel) -> [&'static str; 4] {
    ["start", "--exit-with-stdin", "--channel", channel.as_str()]
}

/// SSH-known-hosts shape: the stable identity names one entry, its first public
/// key is recorded, and a different later key is a refusal -- never an update.
///
/// This is called only after the first-use TLS proof. Existing pins can be
/// matched without a connection; an absent pin must not reach this function
/// until `prove_announced_hub_key` has completed.
fn record_or_match_hub_pin_after_proof_at(
    path: &Path,
    identity: &str,
    presented_spki: &[u8],
) -> Result<Vec<u8>, String> {
    use base64::Engine;

    if presented_spki.is_empty() {
        return Err("refusing an empty hub TLS SPKI".to_string());
    }
    let mut store = load_hub_pin_store(path)?;
    if let Some(encoded) = store.pins.get(identity) {
        let stored = base64::engine::general_purpose::STANDARD
            .decode(encoded)
            .map_err(|error| format!("desktop hub pin store contains invalid SPKI: {error}"))?;
        if stored.is_empty() {
            return Err("desktop hub pin store contains an empty SPKI".to_string());
        }
        if stored != presented_spki {
            return Err(format!(
                "Hub identity changed for {identity}; refusing to send credentials. Stop the hub, verify its replacement, quit Lasterm, then run `lasterm-desktop --reset-hub-pin` and start Lasterm again."
            ));
        }
        return Ok(stored);
    }

    store.pins.insert(
        identity.to_string(),
        base64::engine::general_purpose::STANDARD.encode(presented_spki),
    );
    write_hub_pin_store(path, &store)?;
    Ok(presented_spki.to_vec())
}

/// Reads an existing pin without creating the store directory. The absence of
/// the directory tree is normal on first use. A directory is not a trust
/// record: no pin is written until the announced peer has completed its TLS
/// proof.
fn load_existing_hub_pin_store(path: &Path) -> Result<Option<HubPinStore>, String> {
    #[cfg(unix)]
    {
        let parent = path
            .parent()
            .ok_or_else(|| format!("pin store path {} has no parent", path.display()))?;
        match lasterm_protected_fs::open_directory(parent, false, 0o700) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => {
                return Err(format!(
                    "cannot inspect desktop pin-store directory {}: {error}",
                    parent.display()
                ));
            }
            Ok(directory) => {
                let metadata = directory.metadata().map_err(|error| {
                    format!(
                        "cannot inspect desktop pin-store directory {}: {error}",
                        parent.display()
                    )
                })?;
                validate_owner_only_pin_store_dir(parent, &metadata)?;
            }
        }
        match read_protected_file(path)? {
            Some(contents) => serde_json::from_str(&contents)
                .map(Some)
                .map_err(|error| format!("desktop hub pin store is invalid: {error}")),
            None => Ok(None),
        }
    }
    #[cfg(windows)]
    {
        let parent = path
            .parent()
            .ok_or_else(|| format!("pin store path {} has no parent", path.display()))?;
        match lasterm_protected_fs::open_directory(parent, false, 0o700) {
            Err(error)
                if matches!(
                    error.raw_os_error(),
                    Some(status)
                        if status
                            == windows_sys::Win32::Foundation::ERROR_FILE_NOT_FOUND as i32
                            || status
                                == windows_sys::Win32::Foundation::ERROR_PATH_NOT_FOUND as i32
                ) =>
            {
                // This is a lookup of the pin-store directory, not of a
                // protected leaf. An empty profile has no application tree
                // yet, and no pin record exists before TLS proof. The leaf
                // open below deliberately remains stricter: there, status 3
                // can mean an established store's ancestor vanished.
                return Ok(None);
            }
            Err(error) => {
                return Err(format!(
                    "cannot inspect desktop pin-store directory {}: {error}",
                    parent.display()
                ))
            }
            Ok(directory) => {
                let metadata = directory.metadata().map_err(|error| {
                    format!(
                        "cannot inspect desktop pin-store directory {}: {error}",
                        parent.display()
                    )
                })?;
                validate_windows_runtime_dir(
                    parent,
                    &metadata,
                    windows_metadata_is_reparse_point(&metadata),
                )?;
            }
        }
        match read_protected_file(path)? {
            Some(contents) => serde_json::from_str(&contents)
                .map(Some)
                .map_err(|error| format!("desktop hub pin store is invalid: {error}")),
            None => Ok(None),
        }
    }
}

fn existing_hub_pin_at(path: &Path, identity: &str) -> Result<Option<Vec<u8>>, String> {
    use base64::Engine;

    let Some(store) = load_existing_hub_pin_store(path)? else {
        return Ok(None);
    };
    let Some(encoded) = store.pins.get(identity) else {
        return Ok(None);
    };
    let stored = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .map_err(|error| format!("desktop hub pin store contains invalid SPKI: {error}"))?;
    if stored.is_empty() {
        return Err("desktop hub pin store contains an empty SPKI".to_string());
    }
    Ok(Some(stored))
}

fn match_existing_hub_pin(stored_spki: Vec<u8>, presented_spki: &[u8]) -> Result<Vec<u8>, String> {
    if stored_spki != presented_spki {
        return Err(format!(
            "Hub identity changed for {LOOPBACK_HUB_PIN_KEY}; refusing to send credentials. Stop the hub, verify its replacement, quit Lasterm, then run `lasterm-desktop --reset-hub-pin` and start Lasterm again."
        ));
    }
    Ok(stored_spki)
}

fn load_hub_pin_store(path: &Path) -> Result<HubPinStore, String> {
    prepare_hub_pin_store_dir(
        path.parent()
            .ok_or_else(|| format!("pin store path {} has no parent", path.display()))?,
    )?;
    match read_protected_file(path)? {
        Some(contents) => serde_json::from_str(&contents)
            .map_err(|error| format!("desktop hub pin store is invalid: {error}")),
        None => Ok(HubPinStore::default()),
    }
}

#[cfg(unix)]
fn write_hub_pin_store(path: &Path, store: &HubPinStore) -> Result<(), String> {
    use std::sync::atomic::AtomicU64;
    static PIN_STORE_TEMP_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    let parent = path
        .parent()
        .ok_or_else(|| format!("pin store path {} has no parent", path.display()))?;
    prepare_hub_pin_store_dir(parent)?;
    let (directory, leaf) = lasterm_protected_fs::open_parent(path).map_err(|error| {
        format!(
            "cannot inspect desktop pin-store directory {}: {error}",
            parent.display()
        )
    })?;
    let directory_metadata = directory.metadata().map_err(|error| {
        format!(
            "cannot inspect desktop pin-store directory {}: {error}",
            parent.display()
        )
    })?;
    validate_owner_only_pin_store_dir(parent, &directory_metadata)?;
    let bytes = serde_json::to_vec_pretty(store)
        .map_err(|error| format!("cannot encode desktop hub pin store: {error}"))?;
    for _ in 0..128 {
        let temporary = lasterm_protected_fs::LeafName::new(std::ffi::OsStr::new(&format!(
            ".{}.{}.{}.tmp",
            leaf.as_os_str().to_str().unwrap_or("known_hubs"),
            std::process::id(),
            PIN_STORE_TEMP_SEQUENCE.fetch_add(1, Ordering::Relaxed)
        )))
        .map_err(|error| {
            format!("cannot allocate desktop hub pin-store temporary leaf: {error}")
        })?;
        match create_owner_only_file(&directory, &temporary, &bytes) {
            Ok(temporary_file) => {
                drop(temporary_file);
                match directory.rename(&temporary, &leaf, true) {
                    // The rename is atomic but not durable until the directory is
                    // synced: a crash could lose it, and the next start would then
                    // trust whichever hub answered first (#223, #211).
                    Ok(()) => {
                        return directory.sync_all().map_err(|error| {
                            format!(
                                "the desktop hub pin store was replaced, but the change could not be made durable: {error}"
                            )
                        });
                    }
                    Err(error) => {
                        let _ = directory.remove_file(&temporary);
                        return Err(format!(
                            "cannot atomically replace desktop hub pin store: {error}"
                        ));
                    }
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(format!("cannot create desktop hub pin store: {error}")),
        }
    }
    Err("could not allocate a temporary desktop hub pin-store file".to_string())
}

#[cfg(windows)]
fn write_hub_pin_store(path: &Path, store: &HubPinStore) -> Result<(), String> {
    use std::sync::atomic::AtomicU64;
    static PIN_STORE_TEMP_SEQUENCE: AtomicU64 = AtomicU64::new(0);
    let parent = path
        .parent()
        .ok_or_else(|| format!("pin store path {} has no parent", path.display()))?;
    let directory = prepare_hub_pin_store_dir(parent)?;
    let (_, leaf) = lasterm_protected_fs::open_parent(path).map_err(|error| {
        format!(
            "cannot inspect desktop pin-store directory {}: {error}",
            parent.display()
        )
    })?;
    let bytes = serde_json::to_vec_pretty(store)
        .map_err(|error| format!("cannot encode desktop hub pin store: {error}"))?;
    for _ in 0..128 {
        let temporary = lasterm_protected_fs::LeafName::new(std::ffi::OsStr::new(&format!(
            ".{}.{}.{}.tmp",
            leaf.as_os_str().to_str().unwrap_or("known_hubs"),
            std::process::id(),
            PIN_STORE_TEMP_SEQUENCE.fetch_add(1, Ordering::Relaxed)
        )))
        .map_err(|error| {
            format!("cannot allocate desktop hub pin-store temporary leaf: {error}")
        })?;
        match create_owner_only_file(&directory, &temporary, &bytes) {
            Ok(temporary_file) => {
                drop(temporary_file);
                // The rename is MOVEFILE_WRITE_THROUGH: it returns once the change
                // is on disk, so there is no directory sync to add here.
                match directory.rename(&temporary, &leaf, true) {
                    Ok(()) => return Ok(()),
                    Err(error) => {
                        let _ = directory.remove_file(&temporary);
                        return Err(format!(
                            "cannot atomically replace desktop hub pin store: {error}"
                        ));
                    }
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(format!("cannot create desktop hub pin store: {error}")),
        }
    }
    Err("could not allocate a temporary desktop hub pin-store file".to_string())
}

#[cfg(unix)]
fn prepare_hub_pin_store_dir(path: &Path) -> Result<(), String> {
    let directory = lasterm_protected_fs::open_directory(path, true, 0o700).map_err(|error| {
        format!(
            "cannot create desktop pin-store directory {}: {error}",
            path.display()
        )
    })?;
    let metadata = directory.metadata().map_err(|error| {
        format!(
            "cannot inspect desktop pin-store directory {}: {error}",
            path.display()
        )
    })?;
    validate_owner_only_pin_store_dir(path, &metadata)
}

#[cfg(unix)]
fn validate_owner_only_pin_store_dir(
    path: &Path,
    metadata: &std::fs::Metadata,
) -> Result<(), String> {
    validate_runtime_dir(path, metadata)?;
    if metadata.mode() & 0o077 != 0 {
        return Err(format!(
            "refusing desktop pin-store directory {}: it grants group or other permissions",
            path.display()
        ));
    }
    Ok(())
}

#[cfg(windows)]
fn prepare_hub_pin_store_dir(path: &Path) -> Result<lasterm_protected_fs::Directory, String> {
    let directory = lasterm_protected_fs::open_directory(path, true, 0o700).map_err(|error| {
        format!(
            "cannot create desktop runtime directory {}: {error}",
            path.display()
        )
    })?;
    let metadata = directory.metadata().map_err(|error| {
        format!(
            "refusing desktop runtime directory {}: {error}",
            path.display()
        )
    })?;
    validate_windows_runtime_dir(
        path,
        &metadata,
        windows_metadata_is_reparse_point(&metadata),
    )?;
    Ok(directory)
}

/// Create `name` owner-only and write `bytes` to it durably.
fn create_owner_only_file(
    directory: &lasterm_protected_fs::Directory,
    name: &lasterm_protected_fs::LeafName,
    bytes: &[u8],
) -> std::io::Result<std::fs::File> {
    create_then_fill(directory, name, |file| {
        #[cfg(unix)]
        {
            use std::os::fd::AsRawFd;
            if unsafe { libc::fchmod(file.as_raw_fd(), 0o600) } != 0 {
                return Err(std::io::Error::last_os_error());
            }
        }
        file.write_all(bytes)?;
        file.sync_all()
    })
}

/// Create `name`, then fill it. When filling fails, the partial file is
/// removed before the error is returned, so a disk-full or interrupted write
/// leaves no temporary behind in a predictable namespace (#223). A failed
/// removal is reported with the original error rather than instead of it.
fn create_then_fill(
    directory: &lasterm_protected_fs::Directory,
    name: &lasterm_protected_fs::LeafName,
    fill: impl FnOnce(&mut std::fs::File) -> std::io::Result<()>,
) -> std::io::Result<std::fs::File> {
    let mut file = directory.create_new(name)?;
    if let Err(error) = fill(&mut file) {
        drop(file);
        return Err(match directory.remove_file(name) {
            Ok(()) => error,
            Err(cleanup) => std::io::Error::new(
                error.kind(),
                format!("{error}; the partial file could not be removed: {cleanup}"),
            ),
        });
    }
    Ok(file)
}

fn reset_loopback_hub_pin() -> Result<(), String> {
    reset_loopback_hub_pin_at(&desktop_instance_lock_path()?, &hub_pin_store_path()?)
}

/// Removes the pin while holding the desktop's single-instance lock (#230).
///
/// A running desktop keeps its connection and the pin in memory, so rewriting the
/// store under it would revoke nothing; and a desktop starting during the rewrite
/// could read a half-updated store. Holding the lock refuses the first case and
/// makes the second wait, so a reset that succeeds leaves no process trusting the
/// old key.
fn reset_loopback_hub_pin_at(lock_path: &Path, store_path: &Path) -> Result<(), String> {
    let _instance = ProcessLock::try_acquire(lock_path)
        .map_err(|error| {
            format!(
                "cannot acquire desktop lock {}: {error}",
                lock_path.display()
            )
        })?
        .ok_or_else(|| {
            "Lasterm is running. Quit it, including from the tray, then reset the pin again."
                .to_string()
        })?;
    let mut store = load_hub_pin_store(store_path)?;
    if store.pins.remove(LOOPBACK_HUB_PIN_KEY).is_none() {
        return Err("there is no stored loopback hub pin to reset".to_string());
    }
    write_hub_pin_store(store_path, &store)
}

/// Print the recovery result and return the process status used by the command.
/// Keeping this result explicit lets scripts distinguish a completed recovery
/// from a missing, unreadable, or unwritable pin store.
fn report_reset_hub_pin_result(result: Result<(), String>) -> i32 {
    match result {
        Ok(()) => {
            println!("Removed the stored loopback hub pin. Start Lasterm to trust the next hub deliberately.");
            0
        }
        Err(error) => {
            eprintln!("Could not reset the stored loopback hub pin: {error}");
            1
        }
    }
}

fn establish_hub_connection(port: u16, presented_spki: &[u8]) -> Result<(), String> {
    let pin_store_path = hub_pin_store_path()?;
    establish_hub_connection_at(&pin_store_path, port, presented_spki)
}

/// Establishes the connection the shell uses after a hub announcement. A known
/// pin is still matched before any request. On first use, the pinned client
/// performs an unauthenticated TLS probe before the key can enter the store.
fn establish_hub_connection_at(
    pin_store_path: &Path,
    port: u16,
    presented_spki: &[u8],
) -> Result<(), String> {
    let (expected_spki, client) = match existing_hub_pin_at(pin_store_path, LOOPBACK_HUB_PIN_KEY)? {
        Some(stored_spki) => {
            let expected_spki = match_existing_hub_pin(stored_spki, presented_spki)?;
            let client = build_pinned_hub_client(expected_spki.clone())?;
            (expected_spki, client)
        }
        None => {
            validate_announced_hub_spki(presented_spki)?;
            let client = build_pinned_hub_client(presented_spki.to_vec())?;
            prove_announced_hub_key(&client, port)?;
            let expected_spki = record_or_match_hub_pin_after_proof_at(
                pin_store_path,
                LOOPBACK_HUB_PIN_KEY,
                presented_spki,
            )?;
            (expected_spki, client)
        }
    };
    let mut connection = HUB_CONNECTION
        .lock()
        .map_err(|_| "hub connection lock poisoned".to_string())?;
    *connection = Some(HubConnection {
        port,
        expected_spki,
        client,
    });
    HUB_PORT.store(port, Ordering::Relaxed);
    Ok(())
}

fn established_hub_connection() -> Result<HubConnection, String> {
    HUB_CONNECTION
        .lock()
        .map_err(|_| "hub connection lock poisoned".to_string())?
        .clone()
        .ok_or_else(|| {
            "the hub identity was never established; refusing to relay credentials".to_string()
        })
}

// The Windows profile-root ACL audit is intentionally outside this issue's P11
// slice. Still reject reparse points so this reader never silently follows a
// substituted final component on platforms where that metadata is available.
#[cfg(windows)]
fn read_protected_file(path: &Path) -> Result<Option<String>, String> {
    let parent = path.parent().ok_or_else(|| {
        format!(
            "refusing protected file {} without a parent",
            path.display()
        )
    })?;
    let (directory, leaf) = lasterm_protected_fs::open_parent(path)
        .map_err(|error| format!("refusing protected file parent: {error}"))?;
    let parent_metadata = directory
        .metadata()
        .map_err(|error| format!("refusing protected file parent: {error}"))?;
    validate_windows_runtime_dir(
        parent,
        &parent_metadata,
        windows_metadata_is_reparse_point(&parent_metadata),
    )?;
    let mut file = match directory.open_existing(&leaf) {
        Ok(Some(file)) => file,
        Ok(None) => return Ok(None),
        // `open_existing` treats only ERROR_FILE_NOT_FOUND as an absent leaf.
        // Unlike the pin-store directory lookup, ERROR_PATH_NOT_FOUND here can
        // mean an established store's ancestor vanished, so it stays a
        // refusal. The directory lookup can accept an empty application tree
        // because no pin record is written before TLS proof.
        Err(error) => return Err(format!("refusing protected file metadata: {error}")),
    };
    let metadata = file
        .metadata()
        .map_err(|error| format!("refusing protected file metadata: {error}"))?;
    if !metadata.is_file() {
        return Err("refusing protected path that is not a regular file".to_string());
    }
    let mut contents = String::new();
    file.read_to_string(&mut contents)
        .map_err(|error| format!("refusing protected file: {error}"))?;
    Ok(Some(contents))
}

fn shutdown_caller_client_id() -> &'static Mutex<Option<String>> {
    SHUTDOWN_CALLER_CLIENT_ID.get_or_init(|| Mutex::new(None))
}

fn current_shutdown_caller_client_id() -> Option<String> {
    shutdown_caller_client_id().lock().ok()?.clone()
}

// `read_runtime_port` used to live here and returned a port from any record it could
// parse. Startup no longer wants that: a record whose process is gone is a leftover,
// and adopting its port is what pointed this client at a stranger. `await_live_runtime_port`
// replaces it and checks the recorded pid.

// `is_hub_alive` used to live here, and startup adopted whatever answered its
// probe. A successful HTTP response proves only that something is listening, so
// any local process — including one belonging to another user, which cannot read
// this user's auth.json — could receive this client's bearer token by binding the
// port named in a stale runtime.json (#170). Ownership of the single-hub lock is
// the property that actually distinguishes our hub, and the launch path reads it
// from the sidecar's exit code instead.

/// How a launched sidecar resolved.
#[cfg(not(dev))]
enum HubStartOutcome {
    /// It announced a listening endpoint and SPKI on its own stdout.
    Serving(HubAnnouncement),
    /// It exited. `None` means signalled, or the stream ended without saying.
    Exited(Option<i32>),
    /// Neither, within the window.
    Silent,
}

/// The endpoint and SPKI from the hub's own announcement, `lasterm hub
/// listening on https://127.0.0.1:PORT (spki: BASE64) (build: …)`.
///
/// Parsed from a pipe only our child writes to, which is what makes it trustworthy;
/// the value is used to talk to that child and nothing else.
///
/// Deliberately not behind `#[cfg(not(dev))]` like its caller: a plain `cargo test`
/// runs with `dev` set, so gating it would put the one piece of parsing in this path
/// beyond the reach of every test job. Only the `dev` library has no caller, hence
/// the narrow allowance rather than a cfg that would take the tests with it.
#[cfg_attr(dev, allow(dead_code))]
fn parse_listening_announcement(line: &str) -> Option<HubAnnouncement> {
    use base64::Engine;

    const PREFIX: &str = "lasterm hub listening on https://127.0.0.1:";
    let rest = line
        .strip_suffix('\n')
        .unwrap_or(line)
        .strip_prefix(PREFIX)?;
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    let after = &rest[digits.len()..];
    let spki_and_build = after.strip_prefix(" (spki: ")?.strip_suffix(')')?;
    let (encoded_spki, build) = spki_and_build.rsplit_once(") (build: ")?;
    if encoded_spki.is_empty()
        || build.is_empty()
        || encoded_spki.contains(' ')
        || build.contains(' ')
    {
        return None;
    }
    let port = digits.parse::<u16>().ok().filter(|port| *port != 0)?;
    let spki = base64::engine::general_purpose::STANDARD
        .decode(encoded_spki)
        .ok()?;
    if spki.is_empty() {
        return None;
    }
    Some(HubAnnouncement { port, spki })
}

/// Only the tests read the port on its own; the launch path keeps the SPKI too.
#[cfg(test)]
fn parse_listening_port(line: &str) -> Option<u16> {
    parse_listening_announcement(line).map(|announcement| announcement.port)
}

// `await_live_runtime_port` used to live here and answered "which port may I trust"
// from `runtime.json` plus a pid liveness probe. Neither binds the record to whoever
// is on that port: a leftover from a crashed hub names a port anyone may bind, pids
// are reused, another user's process answers the same probe, and the Windows probe
// answers "alive" when it cannot tell — correct for the quit path it was written
// for, inverted here. Attaching to a hub this process did not launch needs that hub
// to prove it holds the record's `ownerToken`, and no endpoint offers that yet.

#[tauri::command]
fn get_hub_auth_token() -> Result<Option<String>, String> {
    let result = read_hub_auth_token();
    match &result {
        Ok(Some(_)) => eprintln!("[lasterm] auto-auth: token found in auth.json"),
        Ok(None) => eprintln!("[lasterm] auto-auth: no valid token in auth.json"),
        Err(error) => eprintln!("[lasterm] auto-auth: {error}"),
    }
    result
}

/// The resolved hub port, or a failure the client shows rather than dials.
///
/// The launch path stores this before the window is shown, so an unresolved value
/// here is a bug in that path — one the client must not paper over by contacting a
/// plausible port.
#[tauri::command]
fn get_hub_port() -> Result<u16, String> {
    match HUB_PORT.load(Ordering::Relaxed) {
        0 => Err("the hub port was never resolved; startup did not complete".to_string()),
        port => Ok(port),
    }
}

fn hub_uploads() -> &'static Mutex<HashMap<u64, Arc<HubUpload>>> {
    HUB_UPLOADS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn hub_upload_deadlines() -> &'static Arc<HubUploadDeadlines> {
    HUB_UPLOAD_DEADLINES.get_or_init(|| {
        let deadlines = Arc::new(HubUploadDeadlines {
            state: Mutex::new(HubUploadDeadlineState::default()),
            changed: Condvar::new(),
        });
        let worker = deadlines.clone();
        std::thread::spawn(move || loop {
            for upload_id in worker.next_expired() {
                expire_hub_upload(upload_id);
            }
        });
        deadlines
    })
}

fn active_hub_relays() -> &'static Mutex<HashSet<u64>> {
    ACTIVE_HUB_RELAYS.get_or_init(|| Mutex::new(HashSet::new()))
}

fn reserve_hub_relay() -> Result<HubRelayAdmission, String> {
    let mut relays = active_hub_relays()
        .lock()
        .map_err(|_| "hub relay admission lock poisoned".to_string())?;
    if relays.len() >= MAX_ACTIVE_HUB_RELAYS {
        return Err("too many active hub relays".to_string());
    }
    let id = NEXT_RELAY_ID
        .fetch_update(Ordering::AcqRel, Ordering::Acquire, |current| {
            current.checked_add(1)
        })
        .map_err(|_| "hub relay identifier sequence exhausted".to_string())?;
    if !admit_hub_relay(&mut relays, id) {
        return Err("too many active hub relays".to_string());
    }
    Ok(HubRelayAdmission { id })
}

fn admit_hub_relay(relays: &mut HashSet<u64>, id: u64) -> bool {
    if relays.len() >= MAX_ACTIVE_HUB_RELAYS {
        return false;
    }
    relays.insert(id)
}

fn parse_relay_identifier(value: &str, label: &str) -> Result<u64, String> {
    value
        .parse::<u64>()
        .map_err(|_| format!("{label} is not an exact unsigned identifier"))
}

fn relay_response_acks() -> &'static Mutex<HashMap<u64, Arc<RelayResponseAck>>> {
    RELAY_RESPONSE_ACKS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn hub_ws_relays() -> &'static Mutex<HashMap<u64, HubWsRelay>> {
    HUB_WS_RELAYS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Builds the pinned TLS configuration shared by the REST, WebSocket, and quit
/// paths. The verifier's sole decision uses the durable desktop pin, never a
/// fresh key from runtime.json.
fn pinned_hub_tls_config(expected_spki: Vec<u8>) -> Result<rustls::ClientConfig, String> {
    use std::sync::Arc;

    if expected_spki.is_empty() {
        return Err("desktop hub pin is empty".to_string());
    }
    Ok(rustls::ClientConfig::builder()
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(tls_identity::SpkiPinVerifier::new(
            expected_spki,
        )))
        .with_no_client_auth())
}

/// Reject malformed announcements before allocating a TLS client. This checks
/// that the bytes are one complete DER SubjectPublicKeyInfo, not merely a
/// non-empty base64 payload.
fn validate_announced_hub_spki(spki: &[u8]) -> Result<(), String> {
    if spki.is_empty() {
        return Err(
            "The hub runtime record has an empty TLS SPKI; refusing to trust it".to_string(),
        );
    }
    let spki_der = rustls::pki_types::SubjectPublicKeyInfoDer::from(spki);
    webpki::RawPublicKeyEntity::try_from(&spki_der).map_err(|error| {
        format!("The hub runtime record has a malformed TLS SPKI; refusing to trust it: {error}")
    })?;
    Ok(())
}

/// Build the pinned REST client once when a hub connection is established.
/// `reqwest::Client` clones retain this client's connection pool. Its only
/// server-identity predicate is the SPKI published beside the listener.
fn build_pinned_hub_client(expected_spki: Vec<u8>) -> Result<reqwest::blocking::Client, String> {
    let config = pinned_hub_tls_config(expected_spki)?;
    reqwest::blocking::Client::builder()
        .no_proxy()
        .timeout(HUB_REQUEST_TIMEOUT)
        .redirect(same_endpoint_redirects())
        .use_preconfigured_tls(config)
        .build()
        .map_err(|error| format!("failed to build the pinned hub client: {error}"))
}

/// The most redirects the pinned client follows for one request.
const MAX_HUB_REDIRECTS: usize = 5;

/// Follow a redirect only back to the endpoint the request was sent to: same
/// scheme, host and port, and at most `MAX_HUB_REDIRECTS` times. By default
/// reqwest follows ten, anywhere, and keeps custom headers such as the owner
/// header across authorities, so a `Location` pointing elsewhere would have sent
/// the request without TLS or the pin (#219).
fn same_endpoint_redirects() -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(|attempt| {
        let Some(origin) = attempt.previous().first().cloned() else {
            return attempt.stop();
        };
        let target = attempt.url();
        let same_endpoint = target.scheme() == origin.scheme()
            && target.host_str() == origin.host_str()
            && target.port_or_known_default() == origin.port_or_known_default();
        if !same_endpoint {
            let refused = format!("the hub redirected to another endpoint ({target})");
            attempt.error(refused)
        } else if attempt.previous().len() > MAX_HUB_REDIRECTS {
            attempt.error("the hub redirected too many times")
        } else {
            attempt.follow()
        }
    })
}

/// The first-use probe deliberately carries no hub credential. Any HTTP status
/// proves enough here: the TLS handshake already verified that the endpoint
/// possesses the private key for the announced SPKI.
fn prove_announced_hub_key(client: &reqwest::blocking::Client, port: u16) -> Result<(), String> {
    client
        .get(relay_hub_url(port, "/")?)
        .send()
        .map(|_| ())
        .map_err(|error| {
            if tls_peer_presented_another_key(&error) {
                "The announced hub peer presented another TLS key; refusing to trust it. Stop the hub, verify its replacement, quit Lasterm, then run `lasterm-desktop --reset-hub-pin` and start Lasterm again.".to_string()
            } else {
                format!(
                    "The announced hub peer could not be reached to prove its TLS key: {}",
                    error_with_sources(&error)
                )
            }
        })
}

fn tls_peer_presented_another_key(error: &reqwest::Error) -> bool {
    error_chain_has_spki_mismatch(error)
}

fn error_chain_has_spki_mismatch(error: &(dyn Error + 'static)) -> bool {
    if matches!(
        error.downcast_ref::<rustls::Error>(),
        Some(rustls::Error::InvalidCertificate(
            rustls::CertificateError::ApplicationVerificationFailure
        ))
    ) {
        return true;
    }
    // Hyper wraps Rustls failures in `io::Error`; its source chain stops at
    // that wrapper, so inspect its retained inner error explicitly.
    if let Some(io_error) = error.downcast_ref::<std::io::Error>() {
        if let Some(inner) = io_error.get_ref() {
            if error_chain_has_spki_mismatch(inner) {
                return true;
            }
        }
    }
    error.source().is_some_and(error_chain_has_spki_mismatch)
}

/// An error followed by each of its sources. A `reqwest::Error` displays only
/// "error sending request for url (…)"; whether the connection was refused,
/// reset or failed its handshake is in the source chain.
fn error_with_sources(error: &(dyn Error + 'static)) -> String {
    let mut text = error.to_string();
    let mut source = error.source();
    while let Some(cause) = source {
        text.push_str(": ");
        text.push_str(&cause.to_string());
        source = cause.source();
    }
    text
}

fn relay_hub_url(port: u16, path: &str) -> Result<String, String> {
    if !path.starts_with('/') || path.contains("://") || path.contains('\n') || path.contains('\r')
    {
        return Err("relay request has an invalid hub path".to_string());
    }
    Ok(format!("https://127.0.0.1:{port}{path}"))
}

fn send_relay_hub_request(
    request: &RelayHubRequest,
    body: Option<reqwest::blocking::Body>,
) -> Result<reqwest::blocking::Response, String> {
    validate_relay_request_headers(&request.headers)?;
    let connection = relay_request_connection(request)?;
    let method = reqwest::Method::from_bytes(request.method.as_bytes())
        .map_err(|error| format!("relay request has an invalid HTTP method: {error}"))?;
    let mut builder = connection
        .client
        .request(method, relay_hub_url(connection.port, &request.path)?);
    for (name, value) in &request.headers {
        let name = reqwest::header::HeaderName::from_bytes(name.as_bytes())
            .map_err(|error| format!("relay request has an invalid header name: {error}"))?;
        let value = reqwest::header::HeaderValue::from_str(value)
            .map_err(|error| format!("relay request has an invalid header value: {error}"))?;
        builder = builder.header(name, value);
    }
    if let Some(body) = body {
        builder = builder.body(body);
    }
    builder
        .send()
        .map_err(|error| format!("pinned hub request failed: {}", error_with_sources(&error)))
}

/// The renderer supplies the URL authority alongside the path. Native still
/// chooses the pinned connection, but only after proving it is the endpoint the
/// URL named; this makes a different port a refusal, never a redirect.
fn relay_request_connection(request: &RelayHubRequest) -> Result<HubConnection, String> {
    let connection = established_hub_connection()?;
    if request.port != connection.port {
        return Err("relay request names a different hub endpoint".to_string());
    }
    Ok(connection)
}

/// Framing and hop-by-hop fields describe the connection chosen by the native
/// client, not an individual request. A renderer may invoke this command
/// directly, so this boundary refuses them before reqwest can forward a
/// conflicting body length onto a pooled HTTP/1 connection.
fn validate_relay_request_headers(headers: &[(String, String)]) -> Result<(), String> {
    const FORBIDDEN: &[&str] = &[
        "connection",
        "content-length",
        "keep-alive",
        "proxy-connection",
        "te",
        "trailer",
        "transfer-encoding",
        "upgrade",
    ];
    if let Some((name, _)) = headers.iter().find(|(name, _)| {
        FORBIDDEN
            .iter()
            .any(|forbidden| name.eq_ignore_ascii_case(forbidden))
    }) {
        return Err(format!(
            "relay request header {name} is controlled by the native HTTP transport"
        ));
    }
    Ok(())
}

fn response_head(response: &reqwest::blocking::Response, id: u64) -> RelayHubHead {
    RelayHubHead {
        id: id.to_string(),
        status: response.status().as_u16(),
        status_text: response
            .status()
            .canonical_reason()
            .unwrap_or_default()
            .to_string(),
        headers: response
            .headers()
            .iter()
            .filter_map(|(name, value)| {
                value
                    .to_str()
                    .ok()
                    .map(|value| (name.to_string(), value.to_string()))
            })
            .collect(),
    }
}

/// Push at most one response frame past the hub socket until the webview has
/// accepted the preceding frame. If it stops reading, this thread stops reading
/// too and TCP carries lossless backpressure to the hub.
fn new_relay_frame_identity(relay_id: u64, sequence: u64) -> Result<RelayFrameIdentity, String> {
    let mut acknowledgement_token = [0_u8; 16];
    getrandom::fill(&mut acknowledgement_token)
        .map_err(|error| format!("could not create relay acknowledgement identity: {error}"))?;
    Ok(RelayFrameIdentity {
        relay_id,
        sequence,
        acknowledgement_token,
    })
}

fn relay_response_frame(identity: &RelayFrameIdentity, kind: u8, payload: &[u8]) -> Vec<u8> {
    let mut frame = Vec::with_capacity(RELAY_RESPONSE_FRAME_HEADER_BYTES + payload.len());
    frame.extend_from_slice(&identity.relay_id.to_le_bytes());
    frame.extend_from_slice(&identity.sequence.to_le_bytes());
    frame.extend_from_slice(&identity.acknowledgement_token);
    frame.push(kind);
    frame.extend_from_slice(payload);
    frame
}

fn publish_relay_response_frame(
    channel: &tauri::ipc::Channel<tauri::ipc::InvokeResponseBody>,
    acknowledgement: &RelayResponseAck,
    identity: RelayFrameIdentity,
    kind: u8,
    payload: &[u8],
) -> bool {
    // The token is unguessable until the frame has been constructed, so install
    // its credit before publication.  A synchronous Channel callback can now
    // acknowledge the frame without falling into a post-publication gap. Every
    // kind carries credit, the terminal frame included (#219): the relay and its
    // admission are held until the webview has taken the last frame too.
    let Ok(mut outstanding) = acknowledgement.outstanding.lock() else {
        return false;
    };
    *outstanding = Some(identity.clone());
    drop(outstanding);
    if channel
        .send(tauri::ipc::InvokeResponseBody::Raw(relay_response_frame(
            &identity, kind, payload,
        )))
        .is_err()
    {
        if let Ok(mut outstanding) = acknowledgement.outstanding.lock() {
            if outstanding.as_ref() == Some(&identity) {
                *outstanding = None;
            }
        }
        return false;
    }
    true
}

/// End a response with an ERROR frame that carries no credit, because there is
/// no unguessable token to give it: the system random source failed (#219). The
/// webview then learns that cause rather than waiting for its own timeout.
fn publish_uncredited_relay_error(
    channel: &tauri::ipc::Channel<tauri::ipc::InvokeResponseBody>,
    relay_id: u64,
    sequence: u64,
    message: &str,
) {
    let identity = RelayFrameIdentity {
        relay_id,
        sequence,
        acknowledgement_token: [0; 16],
    };
    let _ = channel.send(tauri::ipc::InvokeResponseBody::Raw(relay_response_frame(
        &identity,
        RELAY_RESPONSE_ERROR_FRAME,
        message.as_bytes(),
    )));
}

/// Decide an acknowledgement timeout under the lock an acknowledgement takes
/// (#219). An acknowledgement takes the outstanding identity under that lock and
/// only then signals, so it can be accepted before the deadline and signalled
/// after it. `true`: the frame is still outstanding, and the relay timed out.
/// `false`: an acknowledgement, or a cancellation, took it first.
fn take_timed_out_frame(outstanding: &Mutex<Option<RelayFrameIdentity>>) -> bool {
    outstanding
        .lock()
        .map(|mut frame| frame.take().is_some())
        .unwrap_or(true)
}

/// Wait for the outstanding frame's credit: `Ok(true)` when the relay was
/// cancelled, `Ok(false)` when the frame was acknowledged. A deadline that passes
/// after the frame was taken waits for that signal rather than failing.
fn await_relay_response_credit(
    acknowledgement: &RelayResponseAck,
    receiver: &mpsc::Receiver<bool>,
    timeout: Duration,
) -> Result<bool, String> {
    let stopped = || "desktop response relay acknowledgement stopped".to_string();
    match receiver.recv_timeout(timeout) {
        Ok(cancelled) => Ok(cancelled),
        Err(mpsc::RecvTimeoutError::Disconnected) => Err(stopped()),
        Err(mpsc::RecvTimeoutError::Timeout) => {
            if take_timed_out_frame(&acknowledgement.outstanding) {
                return Err("desktop response relay acknowledgement timed out".to_string());
            }
            receiver.recv_timeout(timeout).map_err(|_| stopped())
        }
    }
}

/// Stream a response body to the webview, one credited frame at a time, and
/// end it with a credited END or ERROR frame. `new_identity` is the frame
/// identity source: the system random source outside tests.
fn stream_relay_response(
    mut body: impl Read,
    channel: &tauri::ipc::Channel<tauri::ipc::InvokeResponseBody>,
    acknowledgement: &RelayResponseAck,
    receiver: &mpsc::Receiver<bool>,
    relay_id: u64,
    new_identity: fn(u64, u64) -> Result<RelayFrameIdentity, String>,
) {
    let finish = |sequence: u64, kind: u8, payload: &[u8]| match new_identity(relay_id, sequence) {
        Ok(identity) => {
            if publish_relay_response_frame(channel, acknowledgement, identity, kind, payload) {
                let _ =
                    await_relay_response_credit(acknowledgement, receiver, HUB_RELAY_ACK_TIMEOUT);
            }
        }
        Err(error) => publish_uncredited_relay_error(channel, relay_id, sequence, &error),
    };
    let mut buffer = vec![0_u8; RELAY_CHUNK_BYTES];
    let mut sequence = 1_u64;
    loop {
        if acknowledgement.cancelled.load(Ordering::Acquire) {
            return;
        }
        let read = match body.read(&mut buffer) {
            Ok(read) => read,
            Err(error) => {
                let message = format!("pinned hub response failed: {error}");
                finish(sequence, RELAY_RESPONSE_ERROR_FRAME, message.as_bytes());
                return;
            }
        };
        if read == 0 {
            finish(sequence, RELAY_RESPONSE_END_FRAME, &[]);
            return;
        }
        let identity = match new_identity(relay_id, sequence) {
            Ok(identity) => identity,
            Err(error) => {
                publish_uncredited_relay_error(channel, relay_id, sequence, &error);
                return;
            }
        };
        if !publish_relay_response_frame(
            channel,
            acknowledgement,
            identity,
            RELAY_RESPONSE_DATA_FRAME,
            &buffer[..read],
        ) {
            return;
        }
        let Some(next_sequence) = sequence.checked_add(1) else {
            return;
        };
        sequence = next_sequence;
        match await_relay_response_credit(acknowledgement, receiver, HUB_RELAY_ACK_TIMEOUT) {
            Ok(false) => {}
            Ok(true) => return,
            Err(message) => {
                finish(sequence, RELAY_RESPONSE_ERROR_FRAME, message.as_bytes());
                return;
            }
        }
    }
}

fn relay_response(
    response: reqwest::blocking::Response,
    channel: tauri::ipc::Channel<tauri::ipc::InvokeResponseBody>,
    admission: HubRelayAdmission,
) -> RelayHubHead {
    let id = admission.id();
    let head = response_head(&response, id);
    let (ack_sender, ack_receiver) = mpsc::sync_channel(1);
    let acknowledgement = Arc::new(RelayResponseAck {
        sender: ack_sender,
        outstanding: Mutex::new(None),
        cancelled: AtomicBool::new(false),
    });
    // A poisoned acknowledgement map cannot make the admitted relay panic and
    // leak its slot. Without the map the response simply reaches its bounded
    // acknowledgement timeout; the task's final release still runs.
    let _ = relay_response_acks()
        .lock()
        .map(|mut acknowledgements| acknowledgements.insert(id, acknowledgement.clone()));
    std::thread::spawn(move || {
        // `admission` stays with this response and its socket until both end.
        let _admission = admission;
        stream_relay_response(
            response,
            &channel,
            &acknowledgement,
            &ack_receiver,
            id,
            new_relay_frame_identity,
        );
        let _ = relay_response_acks()
            .lock()
            .map(|mut acknowledgements| acknowledgements.remove(&id));
    });
    head
}

/// Run a relay command's work on the async runtime's blocking pool (#824).
///
/// Tauri runs a command declared as a plain `fn` on the main thread, which on
/// Windows is the WebView2 UI thread: there, waiting on the hub froze the window
/// for as long as the hub took to answer, up to `HUB_REQUEST_TIMEOUT`. An
/// `async fn` command runs on the async runtime instead, but its body must not
/// block one of the runtime's few workers either, and reqwest's blocking client
/// refuses to run on one. So each relay command that sends to the hub, or waits
/// on an upload's body pipe or response, is an `async fn` that hands that work
/// here and awaits it.
async fn relay_off_main_thread<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|error| format!("desktop relay task failed: {error}"))?
}

#[tauri::command]
async fn relay_hub_request(
    request: RelayHubRequest,
    response: tauri::ipc::Channel<tauri::ipc::InvokeResponseBody>,
) -> Result<RelayHubHead, String> {
    relay_off_main_thread(move || {
        let admission = reserve_hub_relay()?;
        let hub_response = send_relay_hub_request(&request, None)?;
        Ok(relay_response(hub_response, response, admission))
    })
    .await
}

/// Starting an upload does not wait on the hub itself. It runs off the main
/// thread with the upload's other commands all the same: it takes the locks
/// they take, and handles the blocking hub client.
#[tauri::command]
async fn relay_hub_upload_start(request: RelayHubRequest) -> Result<String, String> {
    relay_off_main_thread(move || start_hub_upload(request)).await
}

fn start_hub_upload(request: RelayHubRequest) -> Result<String, String> {
    validate_relay_request_headers(&request.headers)?;
    relay_request_connection(&request)?;
    let mut uploads = hub_uploads()
        .lock()
        .map_err(|_| "relay upload map lock poisoned".to_string())?;
    if uploads.len() >= MAX_ACTIVE_RELAY_UPLOADS {
        return Err("too many active hub uploads".to_string());
    }
    let admission = reserve_hub_relay()?;
    let id = admission.id();
    let (sender, receiver) = mpsc::sync_channel(RELAY_UPLOAD_QUEUE_CHUNKS);
    let (response_sender, response_receiver) = mpsc::channel();
    std::thread::spawn(move || {
        let body = reqwest::blocking::Body::new(HubUploadReader {
            receiver,
            current: std::io::Cursor::new(Vec::new()),
            finished: false,
            aborted: false,
        });
        // The worker owns admission while reqwest owns the request socket. On a
        // successful finish it transfers that admission with the response.
        let _ = response_sender.send((send_relay_hub_request(&request, Some(body)), admission));
    });
    uploads.insert(
        id,
        Arc::new(HubUpload {
            pipe: Mutex::new(HubUploadPipe {
                sender: Some(sender),
                phase: HubUploadPhase::Open,
                chunk_in_flight: false,
            }),
            chunk_finished: Condvar::new(),
            response: Mutex::new(Some(response_receiver)),
        }),
    );
    drop(uploads);
    hub_upload_deadlines().insert(id);
    Ok(id.to_string())
}

/// An `async fn`, as `relay_hub_ws_send` is, still receives the raw IPC body:
/// Tauri hands the command its whole request either way. The claim stays ahead
/// of the copy; only the wait for room in the body pipe goes to the blocking
/// pool.
#[tauri::command]
async fn relay_hub_upload_chunk(request: tauri::ipc::Request<'_>) -> Result<(), String> {
    let upload_id = request
        .headers()
        .get("X-Lasterm-Upload-Id")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| parse_relay_identifier(value, "multipart relay upload id").ok())
        .ok_or_else(|| "multipart relay chunk is missing its upload id".to_string())?;
    let bytes = match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes)
            if !bytes.is_empty() && bytes.len() <= RELAY_CHUNK_BYTES =>
        {
            bytes
        }
        tauri::ipc::InvokeBody::Raw(_) => {
            return Err("multipart relay chunk exceeds the bounded IPC frame size".to_string())
        }
        tauri::ipc::InvokeBody::Json(_) => {
            return Err(format!("multipart relay chunk {RAW_IPC_REFUSAL}"))
        }
    };
    let claim = claim_hub_upload_chunk(upload_id)?;
    // Tauri has already materialised this raw IPC body before entering the
    // command. An oversized body is rejected here without another copy or any
    // relay retention; an admitted bounded frame is copied into the body pipe.
    let bytes = bytes.clone();
    let deadline = Instant::now() + HUB_REQUEST_TIMEOUT;
    relay_off_main_thread(move || send_hub_upload_chunk_claimed(upload_id, claim, bytes, deadline))
        .await
}

#[cfg(test)]
fn send_hub_upload_chunk(upload_id: u64, bytes: Vec<u8>) -> Result<(), String> {
    send_hub_upload_chunk_with_deadline(upload_id, bytes, Instant::now() + HUB_REQUEST_TIMEOUT)
}

#[cfg(test)]
fn send_hub_upload_chunk_with_deadline(
    upload_id: u64,
    bytes: Vec<u8>,
    deadline: Instant,
) -> Result<(), String> {
    let claim = claim_hub_upload_chunk(upload_id)?;
    send_hub_upload_chunk_claimed(upload_id, claim, bytes, deadline)
}

/// Claims the single permitted waiting chunk before copying IPC bytes. The
/// lifecycle mutex makes this claim and the terminal transition mutually
/// exclusive; the bounded-pipe wait itself happens after it is released.
fn claim_hub_upload_chunk(
    upload_id: u64,
) -> Result<
    (
        Arc<HubUpload>,
        mpsc::SyncSender<HubUploadFrame>,
        UploadChunkClaim,
    ),
    String,
> {
    let upload = hub_uploads()
        .lock()
        .map_err(|_| "relay upload map lock poisoned".to_string())?
        .get(&upload_id)
        .cloned()
        .ok_or_else(|| "multipart relay upload is no longer active".to_string())?;
    let mut pipe = upload
        .pipe
        .lock()
        .map_err(|_| "relay upload pipe lock poisoned".to_string())?;
    if pipe.chunk_in_flight {
        return Err("multipart relay upload already has a chunk in flight".to_string());
    }
    let sender = (pipe.phase == HubUploadPhase::Open)
        .then(|| pipe.sender.clone())
        .flatten()
        .ok_or_else(|| "multipart relay upload is no longer active".to_string())?;
    pipe.chunk_in_flight = true;
    drop(pipe);
    Ok((upload.clone(), sender, UploadChunkClaim(upload)))
}

struct UploadChunkClaim(Arc<HubUpload>);

impl Drop for UploadChunkClaim {
    fn drop(&mut self) {
        if let Ok(mut pipe) = self.0.pipe.lock() {
            pipe.chunk_in_flight = false;
            self.0.chunk_finished.notify_all();
        }
    }
}

fn send_hub_upload_chunk_claimed(
    upload_id: u64,
    _claim: (
        Arc<HubUpload>,
        mpsc::SyncSender<HubUploadFrame>,
        UploadChunkClaim,
    ),
    bytes: Vec<u8>,
    deadline: Instant,
) -> Result<(), String> {
    let (_upload, sender, claim) = _claim;
    if send_hub_upload_frame_until(sender, HubUploadFrame::Data(bytes), deadline).is_ok() {
        return Ok(());
    }
    drop(claim);
    let _ = end_hub_upload(upload_id, HubUploadEndReason::ChunkFailure);
    Err("multipart relay upload stopped or timed out before its body completed".to_string())
}

fn send_hub_upload_frame_until(
    sender: mpsc::SyncSender<HubUploadFrame>,
    frame: HubUploadFrame,
    deadline: Instant,
) -> Result<(), HubUploadFrame> {
    let mut frame = frame;
    loop {
        match sender.try_send(frame) {
            Ok(()) => return Ok(()),
            Err(mpsc::TrySendError::Disconnected(frame)) => return Err(frame),
            Err(mpsc::TrySendError::Full(frame)) if Instant::now() >= deadline => {
                return Err(frame)
            }
            Err(mpsc::TrySendError::Full(next)) => {
                frame = next;
                std::thread::sleep(Duration::from_millis(10));
            }
        }
    }
}

/// The only terminal transition for uploads. The winning caller removes the
/// upload from admission-visible state while it changes `Open` to `Ending`; all
/// later finish, cancel, expiry, and chunk-failure calls are inert. It waits for
/// a previously accepted chunk before inserting its terminal frame, so no
/// terminal reason can discard accepted data.
fn end_hub_upload(upload_id: u64, reason: HubUploadEndReason) -> Option<Arc<HubUpload>> {
    let upload = {
        let mut uploads = hub_uploads().lock().ok()?;
        let upload = uploads.get(&upload_id)?.clone();
        let mut pipe = upload.pipe.lock().ok()?;
        if pipe.phase != HubUploadPhase::Open {
            return None;
        }
        pipe.phase = HubUploadPhase::Ending;
        uploads.remove(&upload_id);
        drop(pipe);
        upload
    };
    hub_upload_deadlines().remove(upload_id);

    let deadline = Instant::now() + HUB_REQUEST_TIMEOUT;
    let frame = if matches!(reason, HubUploadEndReason::Finish) {
        HubUploadFrame::Finished
    } else {
        HubUploadFrame::Aborted
    };
    let mut pipe = match upload.pipe.lock() {
        Ok(pipe) => pipe,
        Err(_) => return Some(upload.clone()),
    };
    while pipe.chunk_in_flight {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            pipe.sender.take();
            pipe.phase = HubUploadPhase::Aborted;
            drop(pipe);
            return Some(upload);
        }
        let (next, result) = match upload.chunk_finished.wait_timeout(pipe, remaining) {
            Ok(waited) => waited,
            Err(_) => return Some(upload.clone()),
        };
        pipe = next;
        if result.timed_out() && pipe.chunk_in_flight {
            // The chunk has its own finite deadline and will wake us. Do not
            // emit a terminal frame ahead of the chunk it already accepted.
            pipe.sender.take();
            pipe.phase = HubUploadPhase::Aborted;
            drop(pipe);
            return Some(upload);
        }
    }
    let sent = pipe
        .sender
        .clone()
        .map(|sender| send_hub_upload_frame_until(sender, frame, deadline).is_ok())
        .unwrap_or(false);
    pipe.sender.take();
    pipe.phase = if sent && matches!(reason, HubUploadEndReason::Finish) {
        HubUploadPhase::Finished
    } else {
        HubUploadPhase::Aborted
    };
    drop(pipe);
    Some(upload)
}

#[tauri::command]
async fn relay_hub_upload_finish(
    upload_id: String,
    response: tauri::ipc::Channel<tauri::ipc::InvokeResponseBody>,
) -> Result<RelayHubHead, String> {
    relay_off_main_thread(move || finish_hub_upload(&upload_id, response)).await
}

/// Waits for an accepted chunk and for room for the terminal frame, up to
/// `HUB_REQUEST_TIMEOUT`, then for the hub's answer, as long again.
fn finish_hub_upload(
    upload_id: &str,
    response: tauri::ipc::Channel<tauri::ipc::InvokeResponseBody>,
) -> Result<RelayHubHead, String> {
    let upload_id = parse_relay_identifier(upload_id, "multipart relay upload id")?;
    let upload = end_hub_upload(upload_id, HubUploadEndReason::Finish)
        .ok_or_else(|| "multipart relay upload is no longer active".to_string())?;
    let response_receiver = upload
        .response
        .lock()
        .map_err(|_| "multipart relay upload response lock poisoned".to_string())?
        .take()
        .ok_or_else(|| "multipart relay upload is no longer active".to_string())?;
    let (hub_result, admission) = match response_receiver.recv_timeout(HUB_REQUEST_TIMEOUT) {
        Ok(result) => result,
        Err(mpsc::RecvTimeoutError::Timeout) => {
            return Err(
                "multipart relay upload timed out before receiving a hub response".to_string(),
            );
        }
        Err(mpsc::RecvTimeoutError::Disconnected) => {
            return Err(
                "multipart relay upload stopped before receiving a hub response".to_string(),
            );
        }
    };
    let hub_response = hub_result?;
    Ok(relay_response(hub_response, response, admission))
}

/// Idempotent: `finish` may have won the failure race and already removed it.
/// Ending an upload waits for a chunk in flight and for room for its terminal
/// frame, so this leaves the main thread too.
#[tauri::command]
async fn relay_hub_upload_cancel(upload_id: String) {
    if let Ok(upload_id) = parse_relay_identifier(&upload_id, "multipart relay upload id") {
        let _ = relay_off_main_thread(move || {
            let _ = end_hub_upload(upload_id, HubUploadEndReason::Cancel);
            Ok(())
        })
        .await;
    }
}

fn expire_hub_upload(upload_id: u64) {
    let _ = end_hub_upload(upload_id, HubUploadEndReason::Expiry);
}

fn accept_relay_response_ack(acknowledgement: &RelayResponseAck, identity: &RelayFrameIdentity) {
    if acknowledgement
        .outstanding
        .lock()
        .ok()
        .and_then(|mut outstanding| {
            (outstanding.as_ref() == Some(identity)).then(|| outstanding.take())
        })
        .is_some()
    {
        let _ = acknowledgement.sender.try_send(false);
    }
}

#[tauri::command]
fn relay_hub_response_ack(response_id: String, sequence: String, acknowledgement_token: String) {
    let Ok(relay_id) = parse_relay_identifier(&response_id, "desktop response relay id") else {
        return;
    };
    let Ok(sequence) = parse_relay_identifier(&sequence, "desktop response frame sequence") else {
        return;
    };
    let Ok(token) = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(acknowledgement_token)
    else {
        return;
    };
    let Ok(acknowledgement_token) = <[u8; 16]>::try_from(token.as_slice()) else {
        return;
    };
    let acknowledgement = relay_response_acks()
        .lock()
        .ok()
        .and_then(|acks| acks.get(&relay_id).cloned());
    if let Some(acknowledgement) = acknowledgement {
        accept_relay_response_ack(
            &acknowledgement,
            &RelayFrameIdentity {
                relay_id,
                sequence,
                acknowledgement_token,
            },
        );
    }
}

#[tauri::command]
fn relay_hub_response_cancel(response_id: String) {
    let Ok(response_id) = parse_relay_identifier(&response_id, "desktop response relay id") else {
        return;
    };
    let acknowledgement = relay_response_acks()
        .lock()
        .ok()
        .and_then(|acks| acks.get(&response_id).cloned());
    if let Some(acknowledgement) = acknowledgement {
        acknowledgement.cancelled.store(true, Ordering::Release);
        if let Ok(mut outstanding) = acknowledgement.outstanding.lock() {
            *outstanding = None;
        }
        let _ = acknowledgement.sender.try_send(true);
    }
}

fn relay_hub_ws_url(port: u16) -> String {
    format!("wss://127.0.0.1:{port}/ws")
}

fn send_hub_ws_event(
    channel: &tauri::ipc::Channel<tauri::ipc::InvokeResponseBody>,
    event: &str,
    message: Option<String>,
) {
    let body = serde_json::json!({ "event": event, "message": message });
    let _ = channel.send(tauri::ipc::InvokeResponseBody::Json(body.to_string()));
}

enum HubWsRelayEnd {
    Closed,
    Stopped,
    TransportFailure(String),
}

/// Forwards one native WebSocket message in fixed-size raw IPC frames. Crucially,
/// the next chunk (and therefore the next socket read) waits for the webview's
/// acknowledgement. `Channel::send` itself is push-only and provides no such
/// flow control.
async fn relay_hub_ws_binary(
    bytes: Vec<u8>,
    channel: &tauri::ipc::Channel<tauri::ipc::InvokeResponseBody>,
    relay_id: u64,
    next_sequence: &mut u64,
    acknowledgement: &mut tokio::sync::mpsc::Receiver<RelayFrameIdentity>,
    outstanding: &Arc<Mutex<Option<RelayFrameIdentity>>>,
    close: &mut tokio::sync::mpsc::UnboundedReceiver<()>,
) -> HubWsRelayEnd {
    if bytes.len() > HUB_WS_MAX_MESSAGE_BYTES {
        return HubWsRelayEnd::TransportFailure(format!(
            "hub WebSocket message exceeds the {} byte relay limit",
            HUB_WS_MAX_MESSAGE_BYTES
        ));
    }

    // `bytes` has one bounded owner here. We do not call `read.next()` again
    // until every one of its frames has been acknowledged by the webview.
    // `chunks` would otherwise yield no frame for an empty binary message,
    // making it disappear between the socket and the webview.
    let chunks: Vec<&[u8]> = if bytes.is_empty() {
        vec![&[]]
    } else {
        bytes.chunks(RELAY_CHUNK_BYTES).collect()
    };
    let chunk_count = chunks.len();
    for (index, chunk) in chunks.into_iter().enumerate() {
        // The first payload byte identifies the end of this WebSocket message;
        // the native-to-webview envelope ahead of it is identical to REST.
        let identity = match new_relay_frame_identity(relay_id, *next_sequence) {
            Ok(identity) => identity,
            Err(error) => return HubWsRelayEnd::TransportFailure(error),
        };
        let Some(next) = next_sequence.checked_add(1) else {
            return HubWsRelayEnd::TransportFailure(
                "desktop WebSocket relay sequence exhausted".to_string(),
            );
        };
        *next_sequence = next;
        let mut frame = relay_response_frame(&identity, RELAY_RESPONSE_DATA_FRAME, &[]);
        frame.push(u8::from(index + 1 == chunk_count));
        frame.extend_from_slice(chunk);
        if let Ok(mut pending) = outstanding.lock() {
            *pending = Some(identity.clone());
        }
        if channel
            .send(tauri::ipc::InvokeResponseBody::Raw(frame))
            .is_err()
        {
            return HubWsRelayEnd::Stopped;
        }
        // `biased`: when the acknowledgement and the deadline are both ready, the
        // acknowledgement wins rather than a coin toss (#219).
        tokio::select! {
            biased;
            acknowledged = acknowledgement.recv() => {
                if acknowledged.is_none() {
                    return HubWsRelayEnd::Stopped;
                }
            }
            _ = close.recv() => return HubWsRelayEnd::Stopped,
            _ = tokio::time::sleep(HUB_RELAY_ACK_TIMEOUT) => {
                // A frame already taken was acknowledged in time: wait for that
                // signal instead of failing a relay that was about to be credited.
                if take_timed_out_frame(outstanding) {
                    return HubWsRelayEnd::TransportFailure(
                        "desktop WebSocket relay acknowledgement timed out".to_string(),
                    );
                }
                match tokio::time::timeout(HUB_RELAY_ACK_TIMEOUT, acknowledgement.recv()).await {
                    Ok(Some(_)) => {}
                    Ok(None) => return HubWsRelayEnd::Stopped,
                    Err(_) => {
                        return HubWsRelayEnd::TransportFailure(
                            "desktop WebSocket relay acknowledgement stopped".to_string(),
                        )
                    }
                }
            }
        }
    }
    HubWsRelayEnd::Closed
}

async fn wait_for_hub_ws_connect<T, E, F>(future: F, deadline: Duration) -> Result<T, String>
where
    E: std::fmt::Display,
    F: std::future::Future<Output = Result<T, E>>,
{
    match tokio::time::timeout(deadline, future).await {
        Ok(Ok(socket)) => Ok(socket),
        Ok(Err(error)) => Err(format!("pinned hub WebSocket connection failed: {error}")),
        Err(_) => Err("pinned hub WebSocket connection timed out".to_string()),
    }
}

/// A hub peer can keep TCP open while never draining its receive buffer. Bound
/// every socket write so close processing and relay admission are never held by
/// that peer indefinitely.
async fn write_hub_ws_message<S>(
    writer: &mut S,
    message: tokio_tungstenite::tungstenite::Message,
    operation: &str,
) -> Result<(), String>
where
    S: Sink<tokio_tungstenite::tungstenite::Message> + Unpin,
    S::Error: std::fmt::Display,
{
    write_hub_ws_message_with_deadline(writer, message, operation, HUB_REQUEST_TIMEOUT).await
}

async fn write_hub_ws_message_with_deadline<S>(
    writer: &mut S,
    message: tokio_tungstenite::tungstenite::Message,
    operation: &str,
    deadline: Duration,
) -> Result<(), String>
where
    S: Sink<tokio_tungstenite::tungstenite::Message> + Unpin,
    S::Error: std::fmt::Display,
{
    match tokio::time::timeout(deadline, writer.send(message)).await {
        Ok(Ok(())) => Ok(()),
        Ok(Err(error)) => Err(format!("pinned hub WebSocket {operation} failed: {error}")),
        Err(_) => Err(format!("pinned hub WebSocket {operation} timed out")),
    }
}

async fn relay_hub_ws_stream(
    socket: tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
    channel: tauri::ipc::Channel<tauri::ipc::InvokeResponseBody>,
    id: u64,
    receivers: HubWsRelayReceivers,
    outstanding: Arc<Mutex<Option<RelayFrameIdentity>>>,
    explorer_menu: explorer_menu::ExplorerMenu,
) {
    let HubWsRelayReceivers {
        input,
        mut acknowledgement,
        mut close,
    } = receivers;
    let (writer, mut reader) = socket.split();
    // The two directions run apart. Delivering a hub frame waits for the
    // webview's acknowledgement, up to 25 s, and while this loop waited it read
    // nothing the webview sent: a page mounting eight terminals acknowledges
    // slowly and sends an ATTACH and a RESIZE for each, the native input queue
    // (two messages) overflowed, the relay was closed, and every pane's attach
    // then timed out on "Connecting…". What the webview sends now goes out
    // whatever the other direction is waiting for.
    let (pongs, pong_queue) = tokio::sync::mpsc::unbounded_channel();
    let (outbound_end, mut outbound_ended) = tokio::sync::oneshot::channel();
    let outbound = tauri::async_runtime::spawn(async move {
        let _ = outbound_end.send(relay_hub_ws_outbound(writer, input, pong_queue).await);
    });
    let mut next_sequence = 1_u64;
    loop {
        tokio::select! {
            _ = close.recv() => break,
            ended = &mut outbound_ended => {
                if let Ok(Err(error)) = ended {
                    send_hub_ws_event(&channel, "transport_error", Some(error));
                }
                break;
            }
            received = reader.next() => match received {
                Some(Ok(tokio_tungstenite::tungstenite::Message::Binary(bytes))) => {
                    explorer_menu.hub_frame_received(&bytes);
                    match relay_hub_ws_binary(bytes.to_vec(), &channel, id, &mut next_sequence, &mut acknowledgement, &outstanding, &mut close).await {
                        HubWsRelayEnd::Closed => {},
                        HubWsRelayEnd::Stopped => break,
                        HubWsRelayEnd::TransportFailure(error) => {
                            send_hub_ws_event(&channel, "transport_error", Some(error));
                            break;
                        }
                    }
                }
                Some(Ok(tokio_tungstenite::tungstenite::Message::Ping(payload))) => {
                    // The writer belongs to the outbound task; a closed queue
                    // means it has ended, and its end is reported above.
                    let _ = pongs.send(payload);
                }
                Some(Ok(tokio_tungstenite::tungstenite::Message::Close(_))) => {
                    send_hub_ws_event(&channel, "closed", None);
                    break;
                }
                Some(Ok(_)) => {},
                Some(Err(error)) => {
                    send_hub_ws_event(&channel, "transport_error", Some(format!("pinned hub WebSocket read failed: {error}")));
                    break;
                }
                None => {
                    send_hub_ws_event(&channel, "transport_error", Some("pinned hub WebSocket ended without a close frame".to_string()));
                    break;
                }
            }
        }
    }
    // The socket's write half goes with the task that owns it: dropping both
    // halves is what closes the connection the hub sees.
    outbound.abort();
}

/// What the webview sends to the hub, and the pongs the reading side owes.
///
/// Ends with an error when a write fails, and quietly when the webview's side
/// of the queue is gone — which is the relay being taken down.
async fn relay_hub_ws_outbound<S>(
    mut writer: S,
    mut input: tokio::sync::mpsc::Receiver<Vec<u8>>,
    mut pongs: tokio::sync::mpsc::UnboundedReceiver<tokio_tungstenite::tungstenite::Bytes>,
) -> Result<(), String>
where
    S: Sink<tokio_tungstenite::tungstenite::Message> + Unpin,
    S::Error: std::fmt::Display,
{
    loop {
        tokio::select! {
            message = input.recv() => {
                let Some(message) = message else { return Ok(()) };
                write_hub_ws_message(
                    &mut writer,
                    tokio_tungstenite::tungstenite::Message::Binary(message.into()),
                    "write",
                )
                .await?;
            }
            payload = pongs.recv() => {
                let Some(payload) = payload else { return Ok(()) };
                write_hub_ws_message(
                    &mut writer,
                    tokio_tungstenite::tungstenite::Message::Pong(payload),
                    "pong",
                )
                .await?;
            }
        }
    }
}

/// Opens the pinned WebSocket to the hub. A frame over the relay's limit is
/// refused as it states its size, without waiting for its bytes; a message in
/// several frames is refused once those read pass the limit.
async fn dial_hub_ws(
    port: u16,
    expected_spki: Vec<u8>,
) -> Result<
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
    String,
> {
    let mut config = tokio_tungstenite::tungstenite::protocol::WebSocketConfig::default();
    config.max_message_size = Some(HUB_WS_MAX_MESSAGE_BYTES);
    config.max_frame_size = Some(HUB_WS_MAX_MESSAGE_BYTES);
    let tls_config = pinned_hub_tls_config(expected_spki)?;
    let (socket, _) = wait_for_hub_ws_connect(
        tokio_tungstenite::connect_async_tls_with_config(
            relay_hub_ws_url(port),
            Some(config),
            false,
            Some(tokio_tungstenite::Connector::Rustls(Arc::new(tls_config))),
        ),
        HUB_REQUEST_TIMEOUT,
    )
    .await?;
    Ok(socket)
}

#[tauri::command]
async fn relay_hub_ws_connect(
    stream: tauri::ipc::Channel<tauri::ipc::InvokeResponseBody>,
    explorer_menu: tauri::State<'_, explorer_menu::ExplorerMenu>,
) -> Result<String, String> {
    let admission = reserve_hub_relay()?;
    let id = admission.id();
    let connection = match established_hub_connection() {
        Ok(connection) => connection,
        Err(error) => return Err(error),
    };
    let socket = dial_hub_ws(connection.port, connection.expected_spki).await?;

    let (input_sender, input) = tokio::sync::mpsc::channel(HUB_WS_INPUT_QUEUE_MESSAGES);
    let (acknowledgement_sender, acknowledgement) = tokio::sync::mpsc::channel(1);
    let outstanding = Arc::new(Mutex::new(None));
    let (close_sender, close) = tokio::sync::mpsc::unbounded_channel();
    if hub_ws_relays()
        .lock()
        .map(|mut relays| {
            relays.insert(
                id,
                HubWsRelay {
                    input: input_sender,
                    acknowledgement: acknowledgement_sender,
                    outstanding: outstanding.clone(),
                    close: close_sender,
                },
            )
        })
        .is_err()
    {
        return Err("hub WebSocket relay map lock poisoned".to_string());
    }
    let explorer_menu = explorer_menu.inner().clone();
    tauri::async_runtime::spawn(async move {
        // This task owns admission for exactly as long as it owns the socket.
        let _admission = admission;
        relay_hub_ws_stream(
            socket,
            stream,
            id,
            HubWsRelayReceivers {
                input,
                acknowledgement,
                close,
            },
            outstanding,
            explorer_menu,
        )
        .await;
        let _ = hub_ws_relays().lock().map(|mut relays| relays.remove(&id));
    });
    Ok(id.to_string())
}

/// Receives one raw MessagePack frame from the webview. Tauri has already
/// materialised that body before this command runs; an oversized body is
/// rejected without another copy or relay retention. When the native queue is
/// full, the command waits for room instead of failing the relay (#1014): the
/// webview keeps one send in flight (`DesktopWsClient._drainSends`), so at most
/// one waits here, and a paste streamed faster than the socket writes is held
/// back rather than closing the connection.
#[tauri::command]
async fn relay_hub_ws_send(request: tauri::ipc::Request<'_>) -> Result<(), String> {
    let relay_id = request
        .headers()
        .get("X-Lasterm-Ws-Id")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| parse_relay_identifier(value, "WebSocket relay id").ok())
        .ok_or_else(|| "WebSocket input is missing its relay id".to_string())?;
    let input = hub_ws_relays()
        .lock()
        .map_err(|_| "hub WebSocket relay map lock poisoned".to_string())?
        .get(&relay_id)
        .map(|relay| relay.input.clone())
        .ok_or_else(|| "WebSocket relay is no longer active".to_string())?;
    let bytes = match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes)
            if !bytes.is_empty() && bytes.len() <= HUB_WS_MAX_MESSAGE_BYTES =>
        {
            bytes.clone()
        }
        tauri::ipc::InvokeBody::Raw(_) => {
            close_hub_ws_relay(relay_id);
            return Err("WebSocket input exceeds the bounded relay message size".to_string());
        }
        tauri::ipc::InvokeBody::Json(_) => {
            close_hub_ws_relay(relay_id);
            return Err(format!("WebSocket input {RAW_IPC_REFUSAL}"));
        }
    };
    input.send(bytes).await.map_err(|_| {
        close_hub_ws_relay(relay_id);
        "WebSocket relay is no longer active".to_string()
    })
}

#[tauri::command]
fn relay_hub_ws_ack(relay_id: String, sequence: String, acknowledgement_token: String) {
    let Ok(relay_id) = parse_relay_identifier(&relay_id, "WebSocket relay id") else {
        return;
    };
    let Ok(sequence) = parse_relay_identifier(&sequence, "WebSocket relay frame sequence") else {
        return;
    };
    let Ok(token) = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(acknowledgement_token)
    else {
        return;
    };
    let Ok(acknowledgement_token) = <[u8; 16]>::try_from(token.as_slice()) else {
        return;
    };
    let relay = hub_ws_relays().lock().ok().and_then(|relays| {
        relays
            .get(&relay_id)
            .map(|relay| (relay.acknowledgement.clone(), relay.outstanding.clone()))
    });
    if let Some((sender, outstanding)) = relay {
        accept_hub_ws_ack(
            &sender,
            &outstanding,
            RelayFrameIdentity {
                relay_id,
                sequence,
                acknowledgement_token,
            },
        );
    }
}

fn accept_hub_ws_ack(
    sender: &tokio::sync::mpsc::Sender<RelayFrameIdentity>,
    outstanding: &Mutex<Option<RelayFrameIdentity>>,
    identity: RelayFrameIdentity,
) {
    if outstanding
        .lock()
        .ok()
        .and_then(|mut current| (current.as_ref() == Some(&identity)).then(|| current.take()))
        .is_some()
    {
        let _ = sender.try_send(identity);
    }
}

#[tauri::command]
fn relay_hub_ws_close(relay_id: String) {
    if let Ok(relay_id) = parse_relay_identifier(&relay_id, "WebSocket relay id") {
        close_hub_ws_relay(relay_id);
    }
}

/// How long a document starting up waits for its predecessors' sockets to end.
const STALE_WS_RELAYS_DEADLINE: Duration = Duration::from_secs(2);

/// Close every hub WebSocket relay still open, wait for them to end, and say
/// how many there were.
///
/// A document calls this once, before its first connect, and anything open at
/// that moment belongs to a document that is gone: a reload does not tell
/// native its page has been replaced. Such a relay went on running — frames to
/// a callback nobody held, its admission taken, its hub connection open — and
/// the hub kept that ghost attached to every terminal. The new page, no longer
/// the only client, was granted no write lock and its typing went nowhere; a
/// few reloads also left native too few admissions for its requests.
///
/// Waiting matters for the same reason the in-page reconnect waits (#465): the
/// hub hands a freed lock to the client left alone, so the ghost has to be gone
/// before the new page authenticates.
#[tauri::command]
async fn relay_hub_ws_close_all() -> usize {
    let stale: Vec<u64> = hub_ws_relays()
        .lock()
        .map(|relays| relays.keys().copied().collect())
        .unwrap_or_default();
    for id in &stale {
        close_hub_ws_relay(*id);
    }
    let deadline = Instant::now() + STALE_WS_RELAYS_DEADLINE;
    while Instant::now() < deadline {
        let remaining = hub_ws_relays()
            .lock()
            .map(|relays| stale.iter().any(|id| relays.contains_key(id)))
            .unwrap_or(false);
        if !remaining {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    stale.len()
}

fn close_hub_ws_relay(relay_id: u64) {
    let sender = hub_ws_relays()
        .lock()
        .ok()
        .and_then(|relays| relays.get(&relay_id).map(|relay| relay.close.clone()));
    if let Some(sender) = sender {
        let _ = sender.send(());
    }
}

#[tauri::command]
fn is_tray_available() -> bool {
    TRAY_AVAILABLE.load(Ordering::Relaxed)
}

#[allow(non_snake_case)]
#[tauri::command]
fn set_shutdown_caller_client_id(clientId: Option<String>) {
    if let Ok(mut stored) = shutdown_caller_client_id().lock() {
        *stored = clientId.and_then(|value| {
            let trimmed = value.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        });
    }
}

/// Requests the hub-owned quit sequence. This
/// never repairs a successful request by killing a PID: `/api/quit` owns the
/// agent and terminal teardown, and a missing response is only observed.
fn request_hub_quit(force: bool) -> QuitRequestResult {
    let runtime = match load_runtime_info() {
        RuntimeLoadResult::Absent => return missing_runtime_record_quit_result(),
        RuntimeLoadResult::Unreadable(error) => {
            return QuitRequestResult::Failed(format!(
                "cannot determine whether the hub stopped because runtime.json cannot be read: {error}"
            ));
        }
        RuntimeLoadResult::Present(runtime) => runtime,
    };
    let Some(owner_token) = runtime.owner_token.clone() else {
        return QuitRequestResult::Failed(
            "the running hub does not support the authenticated quit endpoint".to_string(),
        );
    };
    let Some(pid) = runtime
        .pid
        .filter(|pid| *pid != 0 && *pid != std::process::id())
    else {
        return QuitRequestResult::Failed("runtime.json is missing a valid hub pid".to_string());
    };
    let Some(instance_id) = runtime.instance_id.clone() else {
        return QuitRequestResult::Failed(
            "runtime.json is missing the hub instance identity; refusing an unobservable quit"
                .to_string(),
        );
    };
    let target = HubQuitTarget { pid, instance_id };

    let connection = match established_hub_connection() {
        Ok(connection) => connection,
        Err(error) => return QuitRequestResult::Failed(error),
    };
    let owner_header = match owner_token.parse::<reqwest::header::HeaderValue>() {
        Ok(header) => header,
        Err(error) => {
            return QuitRequestResult::Failed(format!(
                "quit request was not sent because its owner header is invalid: {error}"
            ))
        }
    };
    let url = hub_quit_url(connection.port, force);
    let mut request = connection
        .client
        .post(url)
        .header("X-Lasterm-Owner", owner_header);
    if let Some(client_id) = current_shutdown_caller_client_id() {
        request = request.header("X-Lasterm-Client-Id", client_id);
    }

    let response = match request.send() {
        Ok(response) => response,
        Err(error) => return classify_quit_transport_error(error, target),
    };
    if response.status().is_success() {
        return QuitRequestResult::Committed {
            target,
            diagnostic: None,
        };
    }
    let status = response.status().as_u16();
    let body = response.text().unwrap_or_default();
    classify_quit_response(status, &body, target)
}

fn missing_runtime_record_quit_result() -> QuitRequestResult {
    QuitRequestResult::Failed("cannot quit because the hub runtime record is missing".to_string())
}

fn classify_quit_transport_error(
    error: reqwest::Error,
    target: HubQuitTarget,
) -> QuitRequestResult {
    // A connect or request-build error happens before an HTTP request exists.
    // Timeouts and read failures can happen after the hub accepted it, so only
    // those remain ambiguous and must be observed.
    if error.is_connect() || error.is_builder() {
        return QuitRequestResult::Failed(format!("quit request was not sent: {error}"));
    }
    eprintln!("[lasterm] quit response was not observed: {error}");
    QuitRequestResult::Unobserved(target)
}

fn classify_quit_response(status: u16, body: &str, target: HubQuitTarget) -> QuitRequestResult {
    if status == 409 {
        let others = serde_json::from_str::<QuitResponseBody>(body)
            .ok()
            .and_then(|body| body.others)
            .filter(|others| *others > 0);
        return QuitRequestResult::Conflict(others);
    }
    if status == 503 {
        let diagnostic = serde_json::from_str::<QuitResponseBody>(body)
            .ok()
            .and_then(|body| body.message)
            .unwrap_or_else(|| "The local agent was not confirmed stopped.".to_string());
        // /api/quit schedules teardown after it sends this 503. The stopped
        // agent is uncertain; the hub teardown is not, so observe first.
        return QuitRequestResult::Committed {
            target,
            diagnostic: Some(diagnostic),
        };
    }
    QuitRequestResult::Failed(format!("quit request failed with HTTP {status}"))
}

fn hub_quit_url(port: u16, force: bool) -> String {
    let force_query = if force { "?force=1" } else { "" };
    format!("https://127.0.0.1:{port}/api/quit{force_query}")
}

fn observe_hub_quit(target: &HubQuitTarget) -> Result<(), String> {
    observe_hub_quit_with(
        target,
        load_runtime_info,
        is_pid_alive,
        HUB_QUIT_OBSERVE_TIMEOUT,
    )
}

fn observe_hub_quit_with<Load, Alive>(
    target: &HubQuitTarget,
    load_runtime: Load,
    is_pid_alive: Alive,
    timeout: Duration,
) -> Result<(), String>
where
    Load: Fn() -> RuntimeLoadResult,
    Alive: Fn(u32) -> bool,
{
    let deadline = Instant::now() + timeout;
    loop {
        let current = load_runtime();
        match &current {
            RuntimeLoadResult::Unreadable(error) => {
                return Err(format!(
                    "Hub teardown could not be confirmed because runtime.json cannot be read: {error}"
                ));
            }
            RuntimeLoadResult::Present(runtime)
                if runtime.instance_id.as_deref() != Some(&target.instance_id) =>
            {
                return Err(
                    "Hub quit target exited, but runtime.json now belongs to a replacement hub"
                        .to_string(),
                );
            }
            RuntimeLoadResult::Absent if !is_pid_alive(target.pid) => {
                // Re-read after liveness so an absent record and dead PID from
                // different moments cannot prove a replacement has gone too.
                match load_runtime() {
                    RuntimeLoadResult::Absent => return Ok(()),
                    RuntimeLoadResult::Unreadable(error) => return Err(format!(
                        "Hub teardown could not be confirmed because runtime.json cannot be read: {error}"
                    )),
                    RuntimeLoadResult::Present(runtime)
                        if runtime.instance_id.as_deref() != Some(&target.instance_id) =>
                    {
                        return Err("Hub quit target exited, but runtime.json now belongs to a replacement hub".to_string());
                    }
                    RuntimeLoadResult::Present(_) => {}
                }
            }
            RuntimeLoadResult::Absent | RuntimeLoadResult::Present(_) => {}
        }
        if Instant::now() >= deadline {
            let detail = match current {
                RuntimeLoadResult::Absent => "runtime record was removed but its PID remains live",
                RuntimeLoadResult::Present(_) => "runtime record remains",
                RuntimeLoadResult::Unreadable(_) => unreachable!(),
            };
            return Err(format!(
                "Hub teardown was not confirmed within {}ms: {detail}",
                timeout.as_millis()
            ));
        }
        std::thread::sleep(HUB_QUIT_OBSERVE_POLL);
    }
}

/// Whether a process id still names a running process.
///
/// Asked of the kernel, not of a command-line tool: `tasklist` answers a
/// no-match with a sentence in the system's own language — on a French Windows,
/// "Information : aucune tâche en service ne correspond aux critères spécifiés"
/// — and exits 0. Parsed as CSV that yields no row, which cannot be told apart
/// from a failure to read the output, so the honest answer was "still alive".
/// The hub could then never be confirmed gone, and quitting ended in "Quit
/// failed" on every localized Windows (#440).
#[cfg(target_os = "windows")]
fn is_pid_alive(pid: u32) -> bool {
    use windows::Win32::Foundation::{CloseHandle, ERROR_INVALID_PARAMETER};
    use windows::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    /// What `GetExitCodeProcess` reports for a process that has not exited.
    const STILL_ACTIVE: u32 = 259;

    // SAFETY: every call is given a handle this function owns and closes, and
    // an out-parameter it owns.
    unsafe {
        match OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) {
            Ok(handle) => {
                let mut exit_code = 0u32;
                // A handle can outlive the process it names, so a successful
                // open is not yet life.
                let alive =
                    GetExitCodeProcess(handle, &mut exit_code).is_ok() && exit_code == STILL_ACTIVE;
                let _ = CloseHandle(handle);
                alive
            }
            // Only "no such process" establishes absence. Access denied says
            // the process is someone else's, not that it is gone.
            Err(error) => error.code() != ERROR_INVALID_PARAMETER.to_hresult(),
        }
    }
}

#[cfg(not(target_os = "windows"))]
fn is_pid_alive(pid: u32) -> bool {
    unsafe extern "C" {
        fn kill(pid: i32, signal: i32) -> i32;
    }

    // POSIX reserves signal 0 for existence/permission probing. ESRCH is the
    // only definite absence; EPERM and every other error fail closed as live,
    // matching packages/hub/src/cli.ts:isPidAlive.
    let result = unsafe { kill(pid as i32, 0) };
    let probe = if result == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error().raw_os_error())
    };
    pid_probe_reports_alive(probe)
}

/// Converts a POSIX PID probe to liveness. Only ESRCH establishes absence; an
/// unavailable probe, EPERM, and every other error remain live.
///
/// Unix only, because Windows has no errno to read: there the same rule is
/// expressed over `tasklist` output, where only a successfully parsed listing
/// that does not contain the pid can mean it is gone.
#[cfg(not(target_os = "windows"))]
fn pid_probe_reports_alive(probe: Result<(), Option<i32>>) -> bool {
    !matches!(probe, Err(Some(3)))
}

// ── Quit-path dialogs over the main window (#874) ────────────────────────────
//
// rfd shows a native dialog on a thread it starts for it. With no owner, the
// dialog is a top-level window of its own, and Windows may leave the main
// window in the foreground once it was raised: the dialog is on screen, but
// Enter goes to the window behind it (#874). Owned by the main window, the
// dialog stays above it, and its thread shares the window's input state, so
// it takes the activation the raise gave the window. Clicking the window while
// it is up activates the dialog, as with any modal dialog, and the window
// cannot be used until it is answered.
//
// Being owned, the dialog sends its owner messages, which the main thread must
// be free to answer: no owned dialog is ever shown from the main thread, which
// is only asked to place the window first.
//
// A dialog owned by a hidden window gets no taskbar button: one that did not
// reach the foreground could then not be found at all. So only a window on
// screen owns a dialog. A question the quit waits for shows the window first,
// from the tray if need be; a notice leaves a window that is in the tray where
// it is, and appears alone, with a taskbar button of its own, as before.

/// How a quit-path dialog stands to the main window.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum DialogPlacement {
    /// A question the quit or the close waits for: the window is unminimized,
    /// shown and focused, from the tray if need be, then owns the dialog.
    OverWindow,
    /// A notice: owned by the window, focused first, when the window is on
    /// screen; alone when it is in the tray (hidden, or minimized where there
    /// is no tray), where it is left.
    OverWindowIfShown,
}

/// The main window, as a quit-path dialog needs it.
trait DialogOwnerWindow: WindowRaiseTarget {
    /// Visible and not minimized.
    fn on_screen(&self) -> Result<bool, String>;
    /// The handle a dialog is owned by.
    fn dialog_owner(&self) -> Result<DialogOwner, String>;
}

impl<R: tauri::Runtime> DialogOwnerWindow for tauri::WebviewWindow<R> {
    fn on_screen(&self) -> Result<bool, String> {
        let visible = self.is_visible().map_err(|error| error.to_string())?;
        let minimized = self.is_minimized().map_err(|error| error.to_string())?;
        Ok(visible && !minimized)
    }

    fn dialog_owner(&self) -> Result<DialogOwner, String> {
        DialogOwner::of(self)
    }
}

/// The main window's handle, for a dialog to be owned by it.
///
/// Read on the main thread, where the window lives. Read from another thread,
/// Tauri waits for the main thread to answer with no time limit, and a main
/// thread that no longer runs (#872) would hold the quit for ever.
struct DialogOwner {
    window: RawWindowHandle,
    display: RawDisplayHandle,
}

// SAFETY: the handles only name the window. rfd hands them to the dialog it
// creates on a thread of its own, as tauri-plugin-dialog does with the builder
// that holds them, and the main window lives as long as the app.
unsafe impl Send for DialogOwner {}

impl DialogOwner {
    fn of(window: &(impl HasWindowHandle + HasDisplayHandle)) -> Result<Self, String> {
        let handle = window
            .window_handle()
            .map_err(|error| format!("no window handle: {error}"))?;
        let display = window
            .display_handle()
            .map_err(|error| format!("no display handle: {error}"))?;
        Ok(Self {
            window: handle.as_raw(),
            display: display.as_raw(),
        })
    }
}

impl HasWindowHandle for DialogOwner {
    fn window_handle(&self) -> Result<WindowHandle<'_>, HandleError> {
        // SAFETY: the main window outlives every dialog it owns.
        Ok(unsafe { WindowHandle::borrow_raw(self.window) })
    }
}

impl HasDisplayHandle for DialogOwner {
    fn display_handle(&self) -> Result<DisplayHandle<'_>, HandleError> {
        // SAFETY: as for the window handle.
        Ok(unsafe { DisplayHandle::borrow_raw(self.display) })
    }
}

/// A dialog a window can own.
trait OwnableDialog: Sized {
    /// Owned by `owner`, or alone without one.
    fn owned_by(self, owner: Option<&DialogOwner>) -> Self;
}

impl<R: tauri::Runtime> OwnableDialog for MessageDialogBuilder<R> {
    fn owned_by(self, owner: Option<&DialogOwner>) -> Self {
        // tauri-plugin-dialog 2.8 hands the parent to rfd 0.16, which makes it
        // the task dialog's `hwndParent` on Windows. Its GTK dialog ignores it.
        match owner {
            Some(owner) => self.parent(owner),
            None => self,
        }
    }
}

/// Put the window where `placement` wants it, then say what is to own the
/// dialog: the window, or nothing. Runs on the main thread.
///
/// A window that could not be shown, or whose handle cannot be read, owns
/// nothing, so that the dialog still appears.
fn place_window_for_dialog(
    window: &impl DialogOwnerWindow,
    placement: DialogPlacement,
) -> Option<DialogOwner> {
    let label = window.label();
    if placement == DialogPlacement::OverWindowIfShown {
        match window.on_screen() {
            Ok(true) => {}
            Ok(false) => return None,
            Err(error) => {
                eprintln!(
                    "[lasterm] WARN: cannot tell whether window {label} is on screen; the dialog is shown alone: {error}"
                );
                return None;
            }
        }
    }
    if let Err(error) = run_window_raise_actions(window) {
        eprintln!("[lasterm] WARN: the dialog is shown alone: {error}");
        return None;
    }
    match window.dialog_owner() {
        Ok(owner) => Some(owner),
        Err(error) => {
            eprintln!(
                "[lasterm] WARN: window {label} cannot own the dialog, which is shown alone: {error}"
            );
            None
        }
    }
}

/// Place the window for a dialog on the main thread, and wait until it is
/// placed: the dialog is made only once the window stands where it should.
/// `Err` when the main thread did not answer in time.
fn place_for_dialog<S, F, W>(
    schedule: S,
    find_window: F,
    placement: DialogPlacement,
) -> Result<Option<DialogOwner>, String>
where
    S: FnOnce(Box<dyn FnOnce() + Send>) -> Result<(), String>,
    F: FnOnce() -> Option<W> + Send + 'static,
    W: DialogOwnerWindow,
{
    run_after_main_thread_action(schedule, move || {
        Ok(find_window().and_then(|window| place_window_for_dialog(&window, placement)))
    })
}

/// [`place_for_dialog`] for the app's main window. Never called on the main
/// thread, which it waits for.
fn place_main_window_for_dialog(
    app: &tauri::AppHandle,
    placement: DialogPlacement,
) -> Result<Option<DialogOwner>, String> {
    let scheduler = app.clone();
    let main_thread_app = app.clone();
    place_for_dialog(
        move |action| {
            scheduler
                .run_on_main_thread(action)
                .map_err(|error| format!("cannot schedule the window for a dialog: {error}"))
        },
        move || main_thread_app.get_webview_window("main"),
        placement,
    )
}

/// What owns a quit-path dialog. A main thread that did not answer placed
/// nothing, and the dialog is shown alone, as it was before #874.
fn quit_dialog_owner(app: &tauri::AppHandle, placement: DialogPlacement) -> Option<DialogOwner> {
    place_main_window_for_dialog(app, placement).unwrap_or_else(|error| {
        eprintln!("[lasterm] WARN: cannot place the window for a dialog, shown alone: {error}");
        None
    })
}

fn show_shutdown_error(app: &tauri::AppHandle, context: messages::Message, diagnostic: String) {
    let app = app.clone();
    // Not on the main thread, which places the window first: a failed close
    // preference is reported from the window's close request, on that thread.
    std::thread::spawn(move || {
        let owner = quit_dialog_owner(&app, DialogPlacement::OverWindowIfShown);
        let locale = native_locale(&app);
        app.dialog()
            .message(context.with(locale, diagnostic))
            .title(messages::QUIT_FAILED.text(locale))
            .kind(MessageDialogKind::Error)
            .buttons(MessageDialogButtons::Ok)
            .owned_by(owner.as_ref())
            .show(|_| {});
    });
}

/// Report a startup that cannot continue, then leave.
///
/// Returning `Err` from Tauri's `setup` hook panics, so a condition this code
/// expects — a hub already running, a sidecar that refused — would reach the user
/// as a crash with no explanation. The main window is still hidden at that point,
/// which leaves a dialog as the only surface, and the app exits when it is
/// dismissed rather than continuing without a hub.
fn show_startup_failure_then_exit(
    app: tauri::AppHandle,
    context: messages::Message,
    diagnostic: String,
) {
    eprintln!("[lasterm] startup stopped: {diagnostic}");
    let locale = native_locale(&app);
    app.dialog()
        .message(context.with(locale, diagnostic))
        .title(messages::STARTUP_FAILED.text(locale))
        .kind(MessageDialogKind::Error)
        .buttons(MessageDialogButtons::Ok)
        .show(move |_| app.exit(1));
}

fn show_quit_diagnostic_then_exit(app: tauri::AppHandle, diagnostic: String) {
    say_then_leave(
        app,
        messages::AGENT_STOP_UNCONFIRMED,
        messages::AGENT_STOP_UNCONFIRMED_DETAILS,
        diagnostic,
    );
}

fn show_unconfirmed_quit_then_exit(app: tauri::AppHandle, message: String) {
    say_then_leave(
        app,
        messages::QUIT_UNCONFIRMED,
        messages::QUIT_UNCONFIRMED_DETAILS,
        message,
    );
}

/// Say why a quit ended as it did, then leave once that is dismissed.
///
/// A dialog is made on the main thread, as the exit is carried out there. A
/// main thread that no longer runs, as in #872, shows neither: the quit would
/// end in no dialog and no exit. So the main thread is asked first, to place
/// the window for the dialog (#874), and one that does not answer gets no
/// dialog: the reason goes to standard error, and the app leaves without it.
fn say_then_leave(
    app: tauri::AppHandle,
    title: messages::Message,
    context: messages::Message,
    diagnostic: String,
) {
    std::thread::spawn(move || {
        let owner = match place_main_window_for_dialog(&app, DialogPlacement::OverWindowIfShown) {
            Ok(owner) => owner,
            Err(error) => {
                eprintln!(
                    "[lasterm] {}, and no dialog can say it ({error}): {diagnostic}",
                    title.text(messages::ENGLISH)
                );
                finish_quit(&app);
                return;
            }
        };
        let leaving = app.clone();
        let locale = native_locale(&app);
        app.dialog()
            .message(context.with(locale, diagnostic))
            .title(title.text(locale))
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::Ok)
            .owned_by(owner.as_ref())
            .show(move |_| finish_quit(&leaving));
    });
}

fn present_native_quit_consent(app: tauri::AppHandle, others: Option<usize>) {
    // On the thread that read the hub's answer, never the main thread.
    let owner = quit_dialog_owner(&app, DialogPlacement::OverWindow);
    let locale = native_locale(&app);
    let text = match others {
        Some(1) => messages::OTHER_CLIENT_ONE.with(locale, 1),
        Some(count) => messages::OTHER_CLIENTS.with(locale, count),
        None => messages::OTHER_CLIENTS_UNKNOWN.text(locale).to_owned(),
    };
    let confirmed = confirm_native_prompt(
        app.dialog()
            .message(text)
            .title(messages::OTHER_CLIENTS_TITLE.text(locale))
            .kind(MessageDialogKind::Warning)
            .owned_by(owner.as_ref()),
        messages::consent_labels(locale, [messages::QUIT_ANYWAY, messages::CANCEL]),
    );
    let action = quit_coordinator()
        .lock()
        .expect("quit coordinator lock poisoned")
        .resolve_native_consent(confirmed);
    apply_quit_action(app, action);
}

fn confirm_native_prompt(builder: MessageDialogBuilder<tauri::Wry>, labels: [&str; 2]) -> bool {
    let [affirmative, cancel] = labels;
    if !messages::distinct(&labels) {
        return false;
    }
    let result = builder
        .buttons(MessageDialogButtons::OkCancelCustom(
            affirmative.to_owned(),
            cancel.to_owned(),
        ))
        .blocking_show_with_result();
    native_prompt_confirmed(labels, &result)
}

fn native_prompt_confirmed(labels: [&str; 2], result: &MessageDialogResult) -> bool {
    messages::distinct(&labels)
        && match result {
            MessageDialogResult::Custom(label) => label == labels[0],
            MessageDialogResult::Ok | MessageDialogResult::Yes => true,
            MessageDialogResult::No | MessageDialogResult::Cancel => false,
        }
}

fn apply_quit_action(app: tauri::AppHandle, action: QuitAction) {
    match action {
        QuitAction::AskNative { others } => present_native_quit_consent(app, others),
        QuitAction::SendForced { attempt_id } => {
            std::thread::spawn(move || {
                let result = request_hub_quit(true);
                let action = quit_coordinator()
                    .lock()
                    .expect("quit coordinator lock poisoned")
                    .request_finished(attempt_id, true, result);
                apply_quit_action(app, action);
            });
        }
        QuitAction::Observe {
            attempt_id,
            target,
            diagnostic,
        } => {
            std::thread::spawn(move || {
                let observed = observe_hub_quit(&target);
                let action = quit_coordinator()
                    .lock()
                    .expect("quit coordinator lock poisoned")
                    .observation_finished(attempt_id, observed, diagnostic);
                apply_quit_action(app, action);
            });
        }
        QuitAction::Exit => finish_quit(&app),
        QuitAction::ExitWithDiagnostic(diagnostic) => {
            show_quit_diagnostic_then_exit(app, diagnostic)
        }
        QuitAction::ExitUnconfirmed(message) => show_unconfirmed_quit_then_exit(app, message),
        QuitAction::Failed(message) => {
            show_shutdown_error(&app, messages::QUIT_FAILED_DETAILS, message);
        }
        QuitAction::Ignore => {}
    }
}

/// Every quit gesture: the tray's Quit, Quit completely in the close question
/// or its native fallback, and a window close under the "Quit completely"
/// preference. While uploads or downloads are in progress, it asks first (#837, #840).
fn request_app_quit(app: tauri::AppHandle) {
    // A hub that has died has nothing left to stop, nor a record to ask it by:
    // a quit would only fail, and leave the app with no way out but the hub
    // dialog's Quit (#872). Leave as that does.
    if matches!(hub_state(), HubState::Exited(_)) {
        finish_quit(&app);
        return;
    }
    if quit_coordinator()
        .lock()
        .expect("quit coordinator lock poisoned")
        .in_progress()
    {
        // Decided already, uploads or not: the hub is on its way out.
        return;
    }
    let start = uploads_shell().gate.request(Ending::Quit);
    match start {
        Start::Proceed => begin_hub_quit(app),
        Start::Ask {
            in_progress,
            downloads,
        } => ask_about_uploads(app, Ending::Quit, in_progress, downloads),
        Start::AlreadyAsking => {}
    }
}

#[tauri::command]
fn confirm_store_update(
    app: tauri::AppHandle,
    service: tauri::State<'_, store_updates::UpdateService>,
    occurrence: u64,
) -> Result<bool, store_updates::ConfirmUpdateError> {
    store_updates::confirm_update(service.inner(), occurrence, || request_app_quit(app))
}

/// The quit itself: the hub is asked to stop, then the app leaves.
fn begin_hub_quit(app: tauri::AppHandle) {
    let started = quit_coordinator()
        .lock()
        .expect("quit coordinator lock poisoned")
        .begin();
    match started {
        QuitStart::Started(attempt_id) => {
            let request_app = app.clone();
            std::thread::spawn(move || {
                let result = request_hub_quit(false);
                let action = quit_coordinator()
                    .lock()
                    .expect("quit coordinator lock poisoned")
                    .request_finished(attempt_id, false, result);
                apply_quit_action(request_app, action);
            });
        }
        QuitStart::InProgress => {
            // The native dialog is synchronous, so there is no renderer-owned
            // acknowledgement or expiry path to manage here.
        }
    }
}

/// End the quit: leave, or come back when the quit was a restart.
///
/// The hub was asked to stop by the same coordination a real quit uses, so the
/// replacement starts against a hub that is gone rather than one it must fight.
fn finish_quit(app: &tauri::AppHandle) {
    download_commands::interrupt_all(app);
    // From here the window closing is the leaving, not a question about it.
    QUIT_DECIDED.store(true, Ordering::SeqCst);
    if RESTART_AFTER_QUIT.swap(false, Ordering::SeqCst) {
        match relaunch_detached() {
            // Leave the way a killed desktop does, without the cleanup that
            // kills the hub outright. A hub killed outright takes the agent
            // with it, and the agent is what holds the terminals; a hub that
            // sees its parent's pipe close ends of its own accord and leaves
            // them running for the next hub to reattach.
            Ok(()) => std::process::exit(0),
            Err(error) => {
                eprintln!("[lasterm] WARN: cannot start the replacement desktop: {error}");
            }
        }
    }
    leave(|| app.exit(0), || std::process::exit(0), QUIT_EXIT_GRACE);
}

/// How long the event loop gets to end the app once a quit is decided, before
/// the quit ends the process itself.
const QUIT_EXIT_GRACE: Duration = Duration::from_secs(5);

/// Ask the event loop to end the app, and end the process anyway if it has not
/// within `grace`.
///
/// `app.exit` only sends the event loop a message, and the event loop runs on
/// the window's main thread. In #872 that thread no longer ran: the window
/// stayed on screen, frozen, its WebView2 no longer answering, and the quit the
/// coordinator had decided never took effect. Nothing is left to stop by then:
/// the hub has gone, or will end with this process (`--exit-with-stdin`).
fn leave(request_exit: impl FnOnce(), force_exit: impl FnOnce() + Send + 'static, grace: Duration) {
    std::thread::spawn(move || {
        std::thread::sleep(grace);
        eprintln!(
            "[lasterm] the app did not end within {} ms of quitting; ending it",
            grace.as_millis()
        );
        force_exit();
    });
    request_exit();
}

/// Start the desktop that replaces this one, told to wait for the lock.
fn relaunch_detached() -> std::io::Result<()> {
    let executable = std::env::current_exe()?;
    let mut command = std::process::Command::new(executable);
    command.env(RESTART_WAIT_ENV, "1");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // Its own process group and console: the replacement outlives this one.
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        command.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);
    }
    command.spawn().map(|_| ())
}

/// Leave and come back, so a background that needs the other window can be worn.
///
/// The hub is not asked to quit: it is this process's child and ends with it,
/// exactly as it does when the app is closed and started again. The quit
/// coordination is for a user who is leaving — it tells the hub to stop serving
/// and the replacement would then meet a hub on its way out rather than start
/// its own.
///
/// While uploads or downloads are in progress, it asks first, as quitting does
/// (#837, #840).
#[tauri::command]
fn restart_desktop(app: tauri::AppHandle) {
    let start = uploads_shell().gate.request(Ending::Restart);
    match start {
        Start::Proceed => restart_now(&app),
        Start::Ask {
            in_progress,
            downloads,
        } => ask_about_uploads(app, Ending::Restart, in_progress, downloads),
        Start::AlreadyAsking => {}
    }
}

fn restart_now(app: &tauri::AppHandle) {
    RESTART_AFTER_QUIT.store(true, Ordering::SeqCst);
    finish_quit(app);
}

fn handle_tray_quit(app: tauri::AppHandle) {
    request_app_quit(app);
}

fn hide_main_window(app: &tauri::AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    if TRAY_AVAILABLE.load(Ordering::Relaxed) {
        let _ = window.hide();
    } else {
        let _ = window.minimize();
    }
}

/// The close question, natively, when the page did not ask it.
///
/// Asked from a thread of its own: a window whose page cannot be told falls
/// back to it from its close request, on the main thread, which an owned
/// dialog must leave free, as it must leave the event loop running (#874).
fn present_native_window_close_choice(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        let owner = quit_dialog_owner(&app, DialogPlacement::OverWindow);
        let locale = native_locale(&app);
        let confirmed = confirm_native_prompt(
            app.dialog()
                .message(messages::QUIT_CLOSE_QUESTION.text(locale))
                .title(messages::QUIT_TITLE.text(locale))
                .kind(MessageDialogKind::Warning)
                .owned_by(owner.as_ref()),
            messages::consent_labels(locale, [messages::QUIT_COMPLETELY, messages::KEEP_RUNNING]),
        );
        if confirmed {
            request_app_quit(app);
        }
    });
}

fn expire_window_close_presentation(app: tauri::AppHandle, attempt_id: u64) {
    let fallback = window_close_coordinator()
        .lock()
        .expect("window close coordinator lock poisoned")
        .timed_out(attempt_id);
    if fallback {
        present_native_window_close_choice(app);
    }
}

fn begin_window_close_presentation(app: tauri::AppHandle) {
    let started = window_close_coordinator()
        .lock()
        .expect("window close coordinator lock poisoned")
        .begin();
    let WindowCloseStart::Started(attempt_id) = started else {
        return;
    };
    let delivered = app
        .get_webview_window("main")
        .and_then(|window| window.is_visible().ok())
        .unwrap_or(false)
        && app
            .emit("desktop-close-requested", WindowCloseRequest { attempt_id })
            .is_ok();
    if !delivered {
        expire_window_close_presentation(app, attempt_id);
        return;
    }
    std::thread::spawn(move || {
        std::thread::sleep(WINDOW_CLOSE_PRESENTATION_ACK_TIMEOUT);
        expire_window_close_presentation(app, attempt_id);
    });
}

fn handle_native_window_close(app: tauri::AppHandle) {
    match close_behavior_command_result(read_close_behavior()) {
        Ok(CloseBehavior::Hide) => hide_main_window(&app),
        Ok(CloseBehavior::Quit) => {
            request_app_quit(app);
        }
        Ok(CloseBehavior::Ask) => begin_window_close_presentation(app),
        Err(message) => show_shutdown_error(&app, messages::CLOSE_PREFERENCE_FAILED, message),
    }
}

#[tauri::command]
fn acknowledge_desktop_close(app: tauri::AppHandle, attempt_id: u64) {
    let acknowledged = window_close_coordinator()
        .lock()
        .expect("window close coordinator lock poisoned")
        .acknowledged(attempt_id);
    if acknowledged {
        std::thread::spawn(move || {
            std::thread::sleep(WINDOW_CLOSE_ANSWER_TIMEOUT);
            let expired = window_close_coordinator()
                .lock()
                .expect("window close coordinator lock poisoned")
                .answer_timed_out(attempt_id);
            if expired {
                let _ = app.emit("desktop-close-expired", WindowCloseRequest { attempt_id });
            }
        });
    }
}

#[tauri::command]
fn answer_desktop_close(
    app: tauri::AppHandle,
    attempt_id: u64,
    action: WindowCloseChoice,
    remember: bool,
) -> Result<(), String> {
    let accepted = window_close_coordinator()
        .lock()
        .expect("window close coordinator lock poisoned")
        .answer(attempt_id);
    if !accepted {
        return Ok(());
    }
    if remember {
        let behavior = match action {
            WindowCloseChoice::Quit => CloseBehavior::Quit,
            WindowCloseChoice::Tray => CloseBehavior::Hide,
        };
        set_close_behavior(behavior)?;
    }
    match action {
        WindowCloseChoice::Quit => {
            request_app_quit(app);
        }
        WindowCloseChoice::Tray => hide_main_window(&app),
    }
    Ok(())
}

#[tauri::command]
fn cancel_desktop_close(attempt_id: u64) {
    let _ = window_close_coordinator()
        .lock()
        .expect("window close coordinator lock poisoned")
        .answer(attempt_id);
}

// ── This window's uploads (#837) ─────────────────────────────────────────────
//
// The page tells the shell its uploads on every change (`set_uploads_in_progress`),
// and the download engine its downloads (#840); the rules are in `uploads.rs`, and
// this carries them out: the question when quitting, the quit that waits, the
// tray's text. While neither reports any, nothing here acts.

/// What the shell knows of the uploads, and the tray text it shows for them.
/// Never held across a dialog, a main-thread call or a quit.
#[derive(Default)]
struct UploadsShell {
    gate: uploads::QuitGate,
    tray_text: uploads::TrayTextThrottle<uploads::TrayTransferStatus>,
}

static UPLOADS_SHELL: OnceLock<Mutex<UploadsShell>> = OnceLock::new();

/// One notice on screen at a time; the tray keeps the count meanwhile.
static UPLOADS_NOTICE_SHOWN: AtomicBool = AtomicBool::new(false);

/// Tells the page when the quit that waits for its uploads starts or ends.
const UPLOADS_QUIT_PENDING_EVENT: &str = "uploads-quit-pending";

fn uploads_shell() -> std::sync::MutexGuard<'static, UploadsShell> {
    UPLOADS_SHELL
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// The quit that waits for this window's uploads, as the page reads it: `null`,
/// `"quit"` or `"restart"`.
#[derive(Clone, Copy, Serialize)]
struct UploadsQuitPending {
    pending: Option<Ending>,
}

/// Change the uploads' state, then carry out what the change asks for, and
/// tell the page and the tray. Returns the quit that waits, after the change.
fn update_uploads(
    app: &tauri::AppHandle,
    change: impl FnOnce(&mut uploads::QuitGate) -> Step,
) -> Option<Ending> {
    let (before, step, after) = {
        let mut shell = uploads_shell();
        let before = shell.gate.pending();
        let step = change(&mut shell.gate);
        if matches!(step, Step::End(_)) {
            UPLOADS_ENDINGS_IN_FLIGHT.fetch_add(1, Ordering::SeqCst);
        }
        (before, step, shell.gate.pending())
    };
    let pending_changed = before != after;
    if pending_changed {
        let _ = app.emit(
            UPLOADS_QUIT_PENDING_EVENT,
            UploadsQuitPending { pending: after },
        );
    }
    refresh_uploads_tray(app, pending_changed);
    let ends = matches!(step, Step::End(_));
    carry_out_uploads_step(app, step);
    if ends {
        UPLOADS_ENDINGS_IN_FLIGHT.fetch_sub(1, Ordering::SeqCst);
    }
    after
}

fn carry_out_uploads_step(app: &tauri::AppHandle, step: Step) {
    match step {
        Step::Nothing => {}
        Step::End(Ending::Quit) => {
            // No other file starts while the hub ends.
            download_commands::interrupt_all(app);
            begin_hub_quit(app.clone());
        }
        Step::End(Ending::Restart) => restart_now(app),
        Step::Wait { ending, notify } => {
            // A quit leaves: the window goes to the tray now, and the app with
            // it once the uploads end. A restart comes back, so the window stays.
            if ending == Ending::Quit {
                hide_main_window(app);
            }
            if let Some(waiting) = notify {
                notify_uploads_waiting(app.clone(), waiting);
            }
        }
        Step::Notify { waiting } => notify_uploads_waiting(app.clone(), waiting),
    }
}

/// "N uploads and M downloads in progress": quit (or restart) now and resume them later, once
/// they end, or not. Asked over the window, shown again if it was in the tray,
/// and owned by it, so that it is the window Enter goes to (#874).
fn ask_about_uploads(app: tauri::AppHandle, ending: Ending, in_progress: u32, downloads: u32) {
    std::thread::spawn(move || {
        let owner = quit_dialog_owner(&app, DialogPlacement::OverWindow);
        let at_risk = download_commands::progress_at_risk(&app);
        let locale = native_locale(&app);
        let question = uploads::question(ending, in_progress, downloads, at_risk, locale);
        if !question.has_distinct_actions() {
            update_uploads(&app, |gate| gate.answer(Answer::Cancel));
            return;
        }
        let result = app
            .dialog()
            .message(question.message.clone())
            .title(question.title)
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::YesNoCancelCustom(
                question.resume_later.to_string(),
                question.when_finished.to_string(),
                question.cancel.to_string(),
            ))
            .owned_by(owner.as_ref())
            .blocking_show_with_result();
        let answer = uploads_answer(&question, &result);
        update_uploads(&app, |gate| gate.answer(answer));
    });
}

/// The answer a closed question gives. The first button, Quit and resume later,
/// is the default; Esc and the close box are Cancel.
fn uploads_answer(question: &uploads::Question, result: &MessageDialogResult) -> Answer {
    if !question.has_distinct_actions() {
        return Answer::Cancel;
    }
    match result {
        MessageDialogResult::Custom(label) => uploads::answer_for_label(question, label),
        // A dialog that reports its three buttons by place rather than label.
        MessageDialogResult::Yes | MessageDialogResult::Ok => Answer::ResumeLater,
        MessageDialogResult::No => Answer::WhenFinished,
        MessageDialogResult::Cancel => Answer::Cancel,
    }
}

/// While a quit waits, an upload stopped on a conflict cannot end by itself,
/// and its question is in a window nobody sees: say so, once. The window stays
/// in the tray until "Show Lasterm" is chosen: the notice is shown alone while
/// it is there, and over it, owned by it, when it was shown again (#874).
fn notify_uploads_waiting(app: tauri::AppHandle, waiting: u32) {
    if UPLOADS_NOTICE_SHOWN.swap(true, Ordering::SeqCst) {
        return;
    }
    std::thread::spawn(move || {
        let owner = quit_dialog_owner(&app, DialogPlacement::OverWindowIfShown);
        let locale = native_locale(&app);
        let downloads = uploads_shell().gate.downloads().waiting > 0;
        let channel = channel::build_channel();
        let mut label = show_label(channel, locale);
        let mut later = messages::LATER.text(locale);
        if !messages::distinct(&[&label, later]) {
            label = show_label(channel, messages::ENGLISH);
            later = messages::LATER.text(messages::ENGLISH);
        }
        let show = confirm_native_prompt(
            app.dialog()
                .message(uploads::waiting_notice(waiting, downloads, locale))
                .title(channel.product_name())
                .kind(MessageDialogKind::Info)
                .owned_by(owner.as_ref()),
            [&label, later],
        );
        UPLOADS_NOTICE_SHOWN.store(false, Ordering::SeqCst);
        if show {
            if let Err(error) = raise_main_window(app) {
                eprintln!(
                    "[lasterm] WARN: cannot show the window for an upload's question: {error}"
                );
            }
        }
    });
}

/// Offer the tray its new text; it changes at most once a second. The cancel
/// line follows a waiting quit at once.
fn refresh_uploads_tray(app: &tauri::AppHandle, pending_changed: bool) {
    let step = {
        let mut shell = uploads_shell();
        let status = uploads::TrayTransferStatus::new(
            shell.gate.uploads(),
            shell.gate.downloads(),
            shell.gate.pending(),
        );
        shell.tray_text.offer(status, Instant::now())
    };
    follow_tray_text_step(app, step, pending_changed);
}

fn follow_tray_text_step(app: &tauri::AppHandle, step: TrayTextStep, pending_changed: bool) {
    match step {
        TrayTextStep::Show => sync_uploads_tray(app),
        TrayTextStep::Later(delay) => {
            let timer_app = app.clone();
            std::thread::spawn(move || {
                std::thread::sleep(delay);
                let step = uploads_shell().tray_text.timer_fired(Instant::now());
                follow_tray_text_step(&timer_app, step, false);
            });
            if pending_changed {
                sync_uploads_tray(app);
            }
        }
        TrayTextStep::Keep if pending_changed => sync_uploads_tray(app),
        TrayTextStep::Keep => {}
    }
}

/// Bring the tray to the shell's state, on the main thread, where the tray
/// lives. It reads that state there rather than carrying it, so tasks queued
/// out of order still leave the latest.
fn sync_uploads_tray<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    if !TRAY_AVAILABLE.load(Ordering::Relaxed) {
        return;
    }
    let main_app = app.clone();
    if let Err(error) = app.run_on_main_thread(move || {
        if let Some(tray) = main_app.try_state::<UploadsTray>() {
            tray.sync(native_locale(&main_app));
        }
    }) {
        eprintln!("[lasterm] WARN: cannot update the tray for the uploads: {error}");
    }
}

/// The tray's show item: "Show Lasterm", or "Show Lasterm Dev" (#1084).
fn show_label(channel: channel::Channel, locale: &str) -> String {
    messages::SHOW.with(locale, channel.product_name())
}

/// The Tauri context, with this build's identity (build.rs merged it in).
fn app_context<R: tauri::Runtime>() -> tauri::Context<R> {
    tauri::generate_context!()
}

/// The tray, its menu, and the lines the uploads add above "Show Lasterm":
/// the tray's text, disabled (Linux shows no tray tooltips), and "Cancel quit
/// when finished" while one waits.
struct UploadsTray {
    tray: TrayIcon,
    menu: Menu<tauri::Wry>,
    status: MenuItem<tauri::Wry>,
    cancel: MenuItem<tauri::Wry>,
    show: MenuItem<tauri::Wry>,
    quit: MenuItem<tauri::Wry>,
    separator: PredefinedMenuItem<tauri::Wry>,
    /// What the tray shows; touched on the main thread only.
    shown: Mutex<(&'static str, String, TrayMenuTop)>,
}

impl UploadsTray {
    fn sync(&self, locale: &'static str) {
        let (status, pending) = {
            let shell = uploads_shell();
            (*shell.tray_text.shown(), shell.gate.pending())
        };
        let text = status.text(locale);
        let top = TrayMenuTop::for_state(&text, pending);
        let mut shown = self
            .shown
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let language_changed = shown.0 != locale;
        if language_changed {
            let _ = self
                .show
                .set_text(show_label(channel::build_channel(), locale));
            let _ = self.quit.set_text(messages::QUIT.text(locale));
            shown.0 = locale;
        }
        if shown.1 != text {
            if let Err(error) = self.tray.set_tooltip(Some(&text)) {
                eprintln!("[lasterm] WARN: cannot set the tray's tooltip: {error}");
            }
            let _ = self.status.set_text(&text);
            shown.1 = text;
        }
        if let Some(ending) = top.cancel.filter(|_| language_changed || shown.2 != top) {
            let _ = self
                .cancel
                .set_text(uploads::cancel_pending_label(ending, locale));
        }
        if shown.2 != top {
            self.lay_out(shown.2, top);
            shown.2 = top;
        }
    }

    fn lay_out(&self, from: TrayMenuTop, to: TrayMenuTop) {
        if from.status {
            let _ = self.menu.remove(&self.status);
        }
        if from.cancel.is_some() {
            let _ = self.menu.remove(&self.cancel);
        }
        if !from.is_empty() {
            let _ = self.menu.remove(&self.separator);
        }
        let mut at = 0;
        if to.status {
            let _ = self.menu.insert(&self.status, at);
            at += 1;
        }
        if to.cancel.is_some() {
            let _ = self.menu.insert(&self.cancel, at);
            at += 1;
        }
        if !to.is_empty() {
            let _ = self.menu.insert(&self.separator, at);
        }
    }
}

/// Cancel the quit that waits for the uploads. True when there was one.
fn cancel_uploads_quit(app: &tauri::AppHandle) -> bool {
    let mut cancelled = false;
    update_uploads(app, |gate| {
        cancelled = gate.cancel_pending();
        Step::Nothing
    });
    cancelled
}

/// The page's uploads, on every change, and at least once when the last one
/// ends (#837). Only the uploads this window sends count, not those a reader
/// sees.
///
/// - `seq`: 1, 2, 3 … for each call from this document; a report not above
///   the last is dropped, since calls may run out of order. A new document
///   starts again from 1.
/// - `inProgress`: uploads that have not ended (queued, sending, verifying, or
///   waiting for an answer).
/// - `waiting`: of those, the ones stopped on a conflict question.
/// - `failed`: uploads that ended failed and are still listed.
/// - `percent`: how far the bytes of those in progress are, 0–100, or null.
///
/// Answers the quit that waits for them, as `{ pending }`. Async and off the
/// main thread (#824).
#[tauri::command]
async fn set_uploads_in_progress(
    app: tauri::AppHandle,
    seq: u64,
    in_progress: u32,
    waiting: u32,
    failed: u32,
    percent: Option<f64>,
) -> Result<UploadsQuitPending, String> {
    let report = uploads::UploadsReport::from_page(in_progress, waiting, failed, percent);
    tauri::async_runtime::spawn_blocking(move || UploadsQuitPending {
        pending: update_uploads(&app, |gate| gate.report(seq, report)),
    })
    .await
    .map_err(|error| format!("the uploads report was not taken: {error}"))
}

/// The page's Cancel on "Lasterm will quit when these uploads end". True when a
/// quit was waiting.
#[tauri::command]
async fn cancel_quit_when_finished(app: tauri::AppHandle) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || cancel_uploads_quit(&app))
        .await
        .map_err(|error| format!("the waiting quit was not cancelled: {error}"))
}

// ─── Downloads (#840) ────────────────────────────────────────────────────────

/// The folders a native dialog chose for downloads, by the id the page holds.
static DOWNLOAD_ROOTS: OnceLock<Mutex<HashMap<String, DownloadRoot>>> = OnceLock::new();
/// Downloads running, by download and item id.
static DOWNLOADS: OnceLock<Mutex<HashMap<(String, String), downloads::Running>>> = OnceLock::new();

#[derive(Clone)]
struct DownloadRoot {
    dir: PathBuf,
    /// The name the save dialog returned, and what was under it then.
    existing: Option<(String, Option<downloads::Identity>)>,
}

fn download_roots() -> &'static Mutex<HashMap<String, DownloadRoot>> {
    DOWNLOAD_ROOTS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn running_downloads_map() -> &'static Mutex<HashMap<(String, String), downloads::Running>> {
    DOWNLOADS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// What was under the name the save dialog returned, as the page hears it.
#[derive(Serialize)]
struct ExistingFile {
    size: u64,
    /// Milliseconds since the epoch, when the system says.
    mtime: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "snake_case", tag = "outcome")]
enum DownloadTarget {
    Cancelled,
    Chosen {
        root_id: String,
        display: String,
        name: String,
        existing: Option<ExistingFile>,
    },
}

/// The native save dialog for one file (#840 D1): where it goes, and what was there.
#[tauri::command]
async fn pick_download_target(
    app: tauri::AppHandle,
    name: String,
) -> Result<DownloadTarget, String> {
    let (tx, mut rx) = tauri::async_runtime::channel(1);
    app.dialog()
        .file()
        .set_title(messages::SAVE_DOWNLOAD.text(native_locale(&app)))
        .set_file_name(&name)
        .save_file(move |file_path| {
            let _ = tx.blocking_send(file_path);
        });
    let Some(selected) = rx.recv().await else {
        return Err("DIALOG_CLOSED: the save dialog did not answer".to_string());
    };
    let Some(path) = selected else {
        return Ok(DownloadTarget::Cancelled);
    };
    let path = path
        .into_path()
        .map_err(|error| format!("INVALID_PATH: {error}"))?;
    // Taken at once: the dialog's overwrite prompt covered what is there now.
    let existing = downloads::identity_of(&path);
    let (Some(dir), Some(file_name)) = (path.parent(), path.file_name()) else {
        return Err("INVALID_PATH: the chosen path has no folder".to_string());
    };
    let file_name = file_name.to_string_lossy().into_owned();
    let root_id = downloads::random_hex();
    download_roots()
        .lock()
        .map_err(|_| "download roots poisoned".to_string())?
        .insert(
            root_id.clone(),
            DownloadRoot {
                dir: dir.to_path_buf(),
                existing: Some((file_name.clone(), existing)),
            },
        );
    Ok(DownloadTarget::Chosen {
        root_id,
        display: dir.display().to_string(),
        name: file_name,
        existing: existing.map(|identity| ExistingFile {
            size: identity.size,
            mtime: identity
                .modified
                .and_then(|at| at.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|since| since.as_millis() as u64),
        }),
    })
}

#[derive(Deserialize)]
struct DownloadFileRequest {
    download_id: String,
    item_id: String,
    root_id: String,
    rel_path: String,
    /// The machine whose logs come as one ZIP: an id, never an address.
    machine_id: String,
    port: u16,
}

#[derive(Clone, Serialize)]
struct DownloadStarted {
    download_id: String,
    item_id: String,
    etag: Option<String>,
    total: Option<u64>,
}

#[derive(Clone, Serialize)]
struct DownloadProgress {
    download_id: String,
    item_id: String,
    written: u64,
    total: Option<u64>,
}

#[derive(Clone, Serialize)]
struct DownloadEnded {
    download_id: String,
    item_id: String,
    #[serde(flatten)]
    outcome: downloads::Outcome,
}

/// A relative path under a download root. Phase A writes one file under the
/// name the save dialog returned: one name, not empty, `.` or `..`, and on
/// Windows nothing Windows refuses.
fn checked_rel_path(rel: &str) -> Result<&str, String> {
    if rel.contains('/') || (cfg!(windows) && rel.contains('\\')) || rel.contains('\0') {
        return Err("INVALID_PATH: one name only".to_string());
    }
    if rel.is_empty() || rel == "." || rel == ".." {
        return Err("INVALID_PATH: not a name".to_string());
    }
    if cfg!(windows)
        && rel
            .chars()
            .any(|c| matches!(c, ':' | '<' | '>' | '"' | '|' | '?' | '*') || (c as u32) < 32)
    {
        return Err("INVALID_PATH: a name holds a character Windows refuses".to_string());
    }
    Ok(rel)
}

/// The root a dialog chose in this run, by its id.
fn download_root(root_id: &str) -> Result<DownloadRoot, String> {
    download_roots()
        .lock()
        .map_err(|_| "download roots poisoned".to_string())?
        .get(root_id)
        .cloned()
        .ok_or_else(|| "UNKNOWN_ROOT: that folder was not chosen in this run".to_string())
}

/// Hold a cancel flag for one item; refused while that item is being written.
fn claim_download(key: (String, String)) -> Result<Arc<AtomicBool>, String> {
    let mut running = running_downloads_map()
        .lock()
        .map_err(|_| "downloads poisoned".to_string())?;
    if running.contains_key(&key) {
        return Err("DOWNLOAD_RUNNING: that item is being written".to_string());
    }
    let cancel = Arc::new(AtomicBool::new(false));
    running.insert(
        key,
        downloads::Running {
            cancel: cancel.clone(),
        },
    );
    Ok(cancel)
}

/// Set the cancel flag of one item of a download, or of all its items; how many.
fn cancel_running(download_id: &str, item_id: Option<&str>) -> Result<usize, String> {
    let running = running_downloads_map()
        .lock()
        .map_err(|_| "downloads poisoned".to_string())?;
    let mut count = 0;
    for ((download, item), job) in running.iter() {
        if download == download_id && item_id.map_or(true, |wanted| wanted == item) {
            job.cancel.store(true, Ordering::SeqCst);
            count += 1;
        }
    }
    Ok(count)
}

/// The URL of a machine's logs (#1339).
fn machine_logs_url(port: u16, machine_id: &str) -> Result<String, String> {
    let id = checked_id(machine_id)?;
    relay_hub_url(port, &format!("/api/logs/machines/{id}/content"))
}

/// The URL of a host's `route` for one of its paths.
fn host_url(port: u16, host_id: &str, route: &str, path: &str) -> Result<String, String> {
    let id = checked_id(host_id)?;
    let mut url = reqwest::Url::parse(&relay_hub_url(port, &format!("/api/hosts/{id}/{route}"))?)
        .map_err(|error| format!("INVALID_PATH: {error}"))?;
    url.query_pairs_mut().append_pair("path", path);
    Ok(url.to_string())
}

/// An id that stays one part of a URL's path.
fn checked_id(id: &str) -> Result<&str, String> {
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric()) {
        return Err("INVALID_HOST: not a host id".to_string());
    }
    Ok(id)
}

/// Write the logs of a machine under a root a dialog chose (#1339).
#[tauri::command]
async fn download_hub_file_to(
    app: tauri::AppHandle,
    request: DownloadFileRequest,
) -> Result<(), String> {
    start_download(app, request, read_hub_auth_token)
}

/// Check `request`, then fetch and write it on a thread of its own.
fn start_download<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    request: DownloadFileRequest,
    token: impl Fn() -> Result<Option<String>, String>,
) -> Result<(), String> {
    let name = checked_rel_path(&request.rel_path)?.to_string();
    let root = download_root(&request.root_id)?;
    let existing_at_dialog = match &root.existing {
        Some((file_name, identity)) if *file_name == name => *identity,
        _ => None,
    };
    let (client, url) = logs_endpoint(request.port, &request.machine_id, downloads::IDLE_LIMIT)?;
    let token = token()?.ok_or_else(|| "no hub token".to_string())?;
    let key = (request.download_id, request.item_id);
    let cancel = claim_download(key.clone())?;
    let job = downloads::FileJob {
        dir: root.dir,
        name,
        partial: None,
        existing_at_dialog,
    };
    std::thread::spawn(move || {
        let response = match downloads::fetch(&client, &url, &token, &cancel) {
            Some(answer) => answer.map_err(|error| error_with_sources(&error)),
            None => Err("cancelled".to_string()),
        };
        run_download(
            &job,
            response,
            &cancel,
            &key,
            || native_locale(&app),
            &|event, payload| {
                let _ = app.emit(event, payload);
            },
        );
    });
    Ok(())
}

/// One file of a download, from the hub's answer to its end: what the page
/// hears goes through `emit`, never a byte of the file (#840).
fn run_download(
    job: &downloads::FileJob,
    response: Result<impl downloads::Source, String>,
    cancel: &AtomicBool,
    key: &(String, String),
    locale: impl Fn() -> &'static str,
    emit: &dyn Fn(&str, serde_json::Value),
) {
    let send = |event: &str, payload: serde_json::Result<serde_json::Value>| {
        if let Ok(payload) = payload {
            emit(event, payload);
        }
    };
    let outcome = match response {
        Ok(response) => downloads::write_file(
            job,
            response,
            cancel,
            |etag, total| {
                send(
                    "download-started",
                    serde_json::to_value(DownloadStarted {
                        download_id: key.0.clone(),
                        item_id: key.1.clone(),
                        etag,
                        total,
                    }),
                );
            },
            |written, total| {
                send(
                    "download-progress",
                    serde_json::to_value(DownloadProgress {
                        download_id: key.0.clone(),
                        item_id: key.1.clone(),
                        written,
                        total,
                    }),
                );
            },
            &downloads::RealOps,
            &locale,
        ),
        Err(_) if cancel.load(Ordering::SeqCst) => downloads::Outcome::Cancelled,
        Err(error) => downloads::Outcome::Failed {
            error: messages::DOWNLOAD_HUB_UNREACHABLE.with(locale(), error),
            code: None,
        },
    };
    if let Ok(mut running) = running_downloads_map().lock() {
        running.remove(key);
    }
    send(
        "download-ended",
        serde_json::to_value(DownloadEnded {
            download_id: key.0.clone(),
            item_id: key.1.clone(),
            outcome,
        }),
    );
}

/// The client and URL a machine's logs are fetched with: the hub this desktop
/// established, and only on its own port.
fn logs_endpoint(
    port: u16,
    machine_id: &str,
    idle: std::time::Duration,
) -> Result<(reqwest::Client, String), String> {
    let (established, client) = hub_download_client(idle)?;
    if port != established {
        return Err("download names a different hub endpoint".to_string());
    }
    Ok((client, machine_logs_url(port, machine_id)?))
}

/// The established hub's port, and a client that keeps to it: its pinned TLS
/// identity, no total time limit, and `idle` for each wait for bytes.
fn hub_download_client(idle: std::time::Duration) -> Result<(u16, reqwest::Client), String> {
    let connection = established_hub_connection()?;
    let client = downloads::download_client(
        pinned_hub_tls_config(connection.expected_spki.clone())?,
        same_endpoint_redirects(),
        idle,
    )?;
    Ok((connection.port, client))
}

/// Stop one file of a download, or every file of it.
#[tauri::command]
fn cancel_hub_download(download_id: String, item_id: Option<String>) -> Result<(), String> {
    cancel_running(&download_id, item_id.as_deref()).map(|_| ())
}

/// Show a downloaded file in Explorer, selected.
#[tauri::command]
fn reveal_downloaded(
    app: tauri::AppHandle,
    root_id: String,
    rel_path: String,
) -> Result<(), String> {
    let name = checked_rel_path(&rel_path)?;
    let path = download_root(&root_id)?.dir.join(name);
    logs_folder::select(&path)
        .map_err(|error| messages::DOWNLOAD_FOLDER_OPEN_FAILED.with(native_locale(&app), error))
}

/// Open the logs folder of this computer's hub (#1339).
#[tauri::command]
fn open_logs_folder(app: tauri::AppHandle) -> Result<(), String> {
    let failed =
        |error: String| messages::DOWNLOAD_FOLDER_OPEN_FAILED.with(native_locale(&app), error);
    let state_dir = get_state_dir().map_err(failed)?;
    logs_folder::open_in(&state_dir, logs_folder::show).map_err(|error| failed(error.to_string()))
}

#[tauri::command]
async fn pick_and_read_agent_file(
    app: tauri::AppHandle,
    kind: String,
) -> Result<Option<PickedAgentFile>, String> {
    let kind = AgentFileKind::try_from(kind.as_str())?;
    let locale = native_locale(&app);
    let mut dialog = app.dialog().file().set_can_create_directories(false);

    dialog = match kind {
        AgentFileKind::Binary => dialog
            .set_title(messages::SELECT_AGENT_BINARY.text(locale))
            .add_filter(messages::ALL_FILES.text(locale), &["*"]),
        AgentFileKind::Manifest => dialog
            .set_title(messages::SELECT_MANIFEST.text(locale))
            .add_filter(messages::MANIFEST_FILTER.text(locale), &["txt"])
            .add_filter(messages::ALL_FILES.text(locale), &["*"]),
    };

    let (tx, mut rx) = tauri::async_runtime::channel(1);
    dialog.pick_file(move |file_path| {
        let _ = tx.blocking_send(file_path);
    });

    let Some(selected) = rx.recv().await else {
        return Err("DIALOG_CLOSED: file dialog did not return a selection".to_string());
    };
    let Some(path) = selected else {
        return Ok(None);
    };
    let path = path
        .into_path()
        .map_err(|error| format!("INVALID_PATH: {}", error))?;
    let max_bytes = kind.max_bytes();

    tauri::async_runtime::spawn_blocking(move || read_picked_agent_file(path, max_bytes))
        .await
        .map_err(|error| error.to_string())?
        .map(Some)
}

fn read_picked_agent_file(path: PathBuf, max_bytes: u64) -> Result<PickedAgentFile, String> {
    #[expect(
        clippy::disallowed_methods,
        reason = "checks an explicitly user-selected agent file"
    )]
    let selected_metadata = std::fs::symlink_metadata(&path)
        .map_err(|error| format!("INVALID_PATH: failed to inspect selected file: {}", error))?;
    if selected_metadata.file_type().is_symlink() {
        return Err("SYMLINK_NOT_ALLOWED: selected file must not be a symlink".to_string());
    }

    #[expect(
        clippy::disallowed_methods,
        reason = "resolves an explicitly user-selected agent file"
    )]
    let canonical_path = path
        .canonicalize()
        .map_err(|error| format!("INVALID_PATH: failed to resolve selected file: {}", error))?;
    #[expect(
        clippy::disallowed_methods,
        reason = "checks the resolved explicitly user-selected agent file"
    )]
    let canonical_metadata = std::fs::symlink_metadata(&canonical_path)
        .map_err(|error| format!("INVALID_PATH: failed to inspect selected file: {}", error))?;
    if canonical_metadata.file_type().is_symlink() {
        return Err("SYMLINK_NOT_ALLOWED: selected file must not be a symlink".to_string());
    }

    #[expect(
        clippy::disallowed_methods,
        reason = "reads an explicitly user-selected agent file"
    )]
    let file = std::fs::File::open(&canonical_path)
        .map_err(|error| format!("READ_FAILED: failed to open selected file: {}", error))?;
    let metadata = file
        .metadata()
        .map_err(|error| format!("INVALID_PATH: failed to inspect selected file: {}", error))?;
    if !metadata.is_file() {
        return Err("NOT_REGULAR_FILE: selected path must be a regular file".to_string());
    }
    if metadata.len() > max_bytes {
        return Err(format!(
            "TOO_LARGE: selected file is {} bytes, maximum is {} bytes",
            metadata.len(),
            max_bytes
        ));
    }

    let name = canonical_path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| "INVALID_PATH: selected file has no usable name".to_string())?
        .to_string();
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    let mut reader = file.take(max_bytes.saturating_add(1));
    reader
        .read_to_end(&mut bytes)
        .map_err(|error| format!("READ_FAILED: failed to read selected file: {}", error))?;
    if bytes.len() as u64 > max_bytes {
        return Err(format!(
            "TOO_LARGE: selected file is larger than {} bytes",
            max_bytes
        ));
    }

    Ok(PickedAgentFile { name, bytes })
}

#[cfg(target_os = "windows")]
fn set_windows_transparent_background(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    window.set_background_color(Some(tauri::window::Color(0, 0, 0, 0)))
}

/// The hub this desktop launched. Holding its child keeps open the stdin pipe the
/// hub watches (#188) for as long as the app runs; a restart replaces it (#143).
#[cfg(not(dev))]
#[derive(Default)]
struct LaunchedHub(Mutex<Option<tauri_plugin_shell::process::CommandChild>>);

/// Launch the hub sidecar and wait until it serves or fails: at startup, and again
/// when the user restarts a hub that died (#143). On success the child is kept, the
/// connection pinned and the port published. On failure the message is the user's.
#[cfg(not(dev))]
fn launch_hub(app: &tauri::AppHandle) -> Result<u16, String> {
    use tauri_plugin_shell::ShellExt;

    // Nothing here probes a port to decide anything. The desktop launches the
    // sidecar, so the only facts it needs come from a process it owns and from
    // files only this user can read:
    //
    //   * the child's own stdout announces the port it bound. Another user
    //     cannot write to our child's pipe, so this cannot be forged — whereas
    //     an unauthenticated `/api/health` can be answered by anyone who binds
    //     the port first, which is how a stale record used to hand this client's
    //     bearer token to a stranger (#170).
    //   * exit 73 means a hub of this user already holds `hub.lock`. That file is
    //     0600 in the user's state directory, so no other user can hold it.
    //   * `runtime.json` is 0600 and written by the lock holder after it binds.
    //
    // Readiness is therefore observed, never polled, and the wait ends the moment
    // the child resolves either way (#171).
    // A missing bundle, a permissions error or an OS refusal used to panic here,
    // which bypasses the failure dialog entirely — the one path where the user most
    // needs to be told what is wrong, since nothing they can see explains it.
    // `--exit-with-stdin`: the hub stops when this process's end of its stdin
    // pipe closes, which the OS does however this process ends (#188). The pipe
    // lives in the child handle, managed below for the life of the app.
    let sidecar = app
        .shell()
        .sidecar("lasterm-hub")
        .map_err(|error| format!("The hub program could not be located in this build: {error}"))?
        .args(hub_start_args(channel::build_channel()));
    let (mut rx, child) = sidecar
        .spawn()
        .map_err(|error| format!("The hub could not be started: {error}"))?;

    let log_dir = hub_log_dir_in(
        &dirs::data_local_dir().unwrap_or_else(|| std::path::PathBuf::from(".")),
        channel::base_name(),
    );
    #[expect(
        clippy::disallowed_methods,
        reason = "creates the non-protected hub diagnostic-log directory"
    )]
    if let Err(error) = std::fs::create_dir_all(&log_dir) {
        eprintln!("[lasterm] cannot create {}: {error}", log_dir.display());
    }
    // One writer for every launch in this process, bounded in size (#512).
    let log = hub_log::for_this_process(&log_dir);
    let exit_notice = app.clone();

    tauri::async_runtime::spawn(async move {
        // A log this task cannot open must not stop it consuming events: the
        // outcome of startup is decided by what arrives here, and an unread
        // channel would also leave a chatty child blocked on a full pipe. The
        // writer sends a line it cannot write to standard error instead.
        let record = |line: String| log.record(&line);

        use tauri_plugin_shell::process::CommandEvent;
        // Held back until nothing else is waiting to contradict it. Publishing a
        // port the instant it is parsed is what let startup succeed against a
        // child whose termination event was already queued behind that line.
        let mut announced: Option<HubAnnouncement> = None;
        let mut served = false;
        let mut exited = false;
        loop {
            // Anything already queued is taken first, so a pending exit is seen
            // before an announcement is believed. `Empty` means the child has
            // said all it has to say for now, which is when a port becomes usable.
            let event = match rx.try_recv() {
                Ok(event) => event,
                // Empty or disconnected, treated the same and deliberately: on a
                // closed channel the await below returns immediately, and the tail
                // of this task then publishes the exit, which supersedes a port.
                // Naming the two apart would need tokio as a direct dependency for
                // no behavioural difference.
                Err(_) => {
                    if let Some(announcement) = announced.take() {
                        publish_hub_state(HubState::Serving(announcement));
                        served = true;
                    }
                    match rx.recv().await {
                        Some(event) => event,
                        None => break,
                    }
                }
            };

            match event {
                CommandEvent::Stdout(line) => {
                    let text = String::from_utf8_lossy(&line).to_string();
                    if let Some(announcement) = parse_listening_announcement(&text) {
                        announced = Some(announcement);
                    }
                    record(format!("[hub:stdout] {text}"));
                }
                CommandEvent::Stderr(line) => {
                    record(format!("[hub:stderr] {}", String::from_utf8_lossy(&line)));
                }
                CommandEvent::Terminated(payload) => {
                    record(format!(
                        "[hub:exit] code={:?} signal={:?}",
                        payload.code, payload.signal
                    ));
                    publish_hub_state(HubState::Exited(payload.code));
                    // A hub that exits while it is asked to quit ends the quit,
                    // whatever its code: the app leaves, and the window is not
                    // told a hub it is leaving has stopped (#872).
                    let quitting = quit_coordinator()
                        .lock()
                        .expect("quit coordinator lock poisoned")
                        .hub_exited();
                    if !matches!(quitting, QuitAction::Ignore) {
                        apply_quit_action(exit_notice.clone(), quitting);
                    } else if served {
                        notify_hub_exit(&exit_notice, payload.code);
                    }
                    exited = true;
                    break;
                }
                CommandEvent::Error(err) => record(format!("[hub:error] {err}")),
                _ => {}
            }
        }
        // The stream ending without a `Terminated` event leaves the child's fate
        // unknown, which must not read as "still starting" for ever.
        if !exited {
            record("[hub:exit] event stream ended without a termination event".to_string());
            publish_hub_state(HubState::Exited(None));
            if served {
                notify_hub_exit(&exit_notice, None);
            }
        }
    });

    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
    // One read of one state, so there is no pair of cells to see out of step.
    let outcome = loop {
        match hub_state() {
            HubState::Serving(announcement) => break HubStartOutcome::Serving(announcement),
            HubState::Exited(code) => break HubStartOutcome::Exited(code),
            HubState::Starting if std::time::Instant::now() >= deadline => {
                break HubStartOutcome::Silent;
            }
            HubState::Starting => std::thread::sleep(std::time::Duration::from_millis(100)),
        }
    };

    let hub_port = match outcome {
        HubStartOutcome::Serving(announcement) => {
            // No second look, and none possible: `Serving` is published only when
            // the event queue was momentarily empty, and an exit supersedes it, so
            // there is no pair of readings to disagree. A child dying a moment after
            // this is #184, which nothing here can see.
            if let Err(error) = establish_hub_connection(announcement.port, &announcement.spki) {
                if let Err(kill_error) = child.kill() {
                    eprintln!("[lasterm] could not stop hub after pin refusal: {kill_error}");
                }
                return Err(error);
            }
            let launched = app.state::<LaunchedHub>();
            *launched
                .0
                .lock()
                .map_err(|_| "the launched hub lock is poisoned".to_string())? = Some(child);
            announcement.port
        }
        HubStartOutcome::Exited(Some(code)) if code == HUB_LOCK_HELD_EXIT_CODE => {
            // A hub of this user is already running, and this build will not attach
            // to it. Finding its port would mean trusting `runtime.json`, and a
            // record proves nothing about who is on the port it names: a leftover
            // from a crashed hub names a port anyone may bind, and the recorded pid
            // cannot settle it — pids are reused, another user's process answers
            // the same probe, and the Windows probe deliberately answers "alive"
            // when it cannot tell, which is right for the quit path that owns it
            // and wrong here. Attaching safely needs the hub to prove it holds the
            // record's `ownerToken`, which no endpoint offers yet. A hub this desktop
            // launched no longer outlives it (#188), so this one was started another way.
            return Err(
                "A hub of this user is already running. Lasterm will not attach to it: \
                 stop that hub, or open its address in a browser."
                    .to_string(),
            );
        }
        HubStartOutcome::Exited(code) => {
            // The stream can end with the child still alive, and this branch is
            // where that arrives. Killing it here is what keeps an untracked hub
            // from holding the lock after this launch is gone; a child that had
            // already exited makes this a no-op.
            if code.is_none() {
                if let Err(error) = child.kill() {
                    eprintln!("[lasterm] could not stop a hub whose fate is unknown: {error}");
                }
            }
            // `None` is a signal, or a stream that ended without a termination
            // event. It is described rather than printed as a number the operating
            // system never produced.
            let how = match code {
                Some(code) => format!("exited with code {code}"),
                None => "was signalled, or its output stream ended without reporting an exit"
                    .to_string(),
            };
            return Err(format!(
                "The hub {how} instead of serving. Its output is in hub.log in the \
                 application data directory."
            ));
        }
        HubStartOutcome::Silent => {
            // Neither serving nor exited. The child must not be left behind to bind
            // a port and hold the lock after this launch gave up, and a kill that
            // fails must be said rather than dropped: the next launch would meet a
            // holder nobody knows about.
            let message = match child.kill() {
                Ok(()) => "The hub neither reported a listening port nor exited within 15 \
                           seconds, and was stopped. Its output is in hub.log in the \
                           application data directory."
                    .to_string(),
                Err(error) => format!(
                    "The hub neither reported a listening port nor exited within 15 seconds, \
                     and stopping it failed ({error}). It may still be holding the hub lock; \
                     its output is in hub.log in the application data directory."
                ),
            };
            return Err(message);
        }
    };

    Ok(hub_port)
}

/// In release builds, spawn the hub sidecar and wait for it to become ready.
/// In dev builds, the hub is already running externally — just show the window.
fn setup_app(
    app: &mut tauri::App,
    folder: Option<open_folder::FolderRequest>,
) -> Result<(), Box<dyn std::error::Error>> {
    // This is deliberately first: no second desktop may spawn a sidecar, initialise
    // a tray, or show a window. The managed guard keeps its non-inheritable handle
    // alive until this desktop process exits.
    let mut instance = match acquire_desktop_instance(folder.as_ref()) {
        Ok(DesktopInstanceStartup::Primary(instance)) => instance,
        Ok(DesktopInstanceStartup::Secondary) => {
            // The primary acknowledged after `show()` and `set_focus()` completed.
            // There is nothing for this process to initialise or display.
            app.handle().exit(0);
            return Ok(());
        }
        Err(error) => {
            show_startup_failure_then_exit(
                app.handle().clone(),
                messages::STARTUP_INSTANCE_FAILED,
                error,
            );
            return Ok(());
        }
    };

    // The folders File Explorer asked to open (#1236), this start's own first:
    // there before the page that takes them can exist.
    app.manage(open_folder::OpenFolderQueue::with_initial(folder));

    // The unfinished downloads (#840), before the page that asks for them.
    if let Err(error) = download_commands::open(app.handle()) {
        eprintln!("[lasterm] WARN: folder downloads are not available: {error}");
    }

    // `create: false` keeps the main window config in tauri.conf.json while
    // letting us install the builder-only new-window boundary. Construct it
    // before any startup path can look it up by label.
    let background = remembered_window_background();
    let _ = WINDOW_BACKGROUND_AT_LAUNCH.set(background.clone());
    build_main_window(app.handle(), window_material::surface_for_host(&background))?;

    // System tray
    let locale = native_locale(app);
    let show = MenuItemBuilder::with_id("show", show_label(channel::build_channel(), locale))
        .build(app)?;
    let quit = MenuItemBuilder::with_id("quit", messages::QUIT.text(locale)).build(app)?;
    let menu = MenuBuilder::new(app).items(&[&show, &quit]).build()?;
    // Added above those two only while uploads run (#837), so the menu is as it
    // was otherwise.
    let uploads_status = MenuItemBuilder::with_id("uploads-status", uploads::tray_text_idle())
        .enabled(false)
        .build(app)?;
    let cancel_uploads_quit_item = MenuItemBuilder::with_id(
        "cancel-quit-when-finished",
        uploads::cancel_pending_label(Ending::Quit, locale),
    )
    .build(app)?;
    let uploads_separator = PredefinedMenuItem::separator(app)?;

    // A tray entry with no icon is a blank slot: the window can be sent there
    // and never found again. The app's own icon is the one already bundled for
    // every other surface, so the thing in the tray looks like the thing it is.
    let tray = TrayIconBuilder::new()
        .tooltip(uploads::tray_text_idle())
        .menu(&menu)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "show" => {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }
            "quit" => {
                handle_tray_quit(app.clone());
            }
            "cancel-quit-when-finished" => {
                cancel_uploads_quit(app);
            }
            _ => {}
        })
        .build(app);

    match tray {
        Ok(tray) => {
            if let Some(icon) = app.default_window_icon().cloned() {
                if let Err(error) = tray.set_icon(Some(icon)) {
                    eprintln!("[lasterm] WARN: cannot give the tray its icon: {error}");
                }
            } else {
                eprintln!("[lasterm] WARN: this build bundles no window icon for the tray");
            }
            TRAY_AVAILABLE.store(true, Ordering::Relaxed);
            app.manage(UploadsTray {
                tray: tray.clone(),
                menu,
                status: uploads_status,
                cancel: cancel_uploads_quit_item,
                show,
                quit,
                separator: uploads_separator,
                shown: Mutex::new((
                    locale,
                    uploads::tray_text_idle().to_string(),
                    TrayMenuTop::default(),
                )),
            });
            app.manage(tray);
        }
        Err(error) => {
            TRAY_AVAILABLE.store(false, Ordering::Relaxed);
            eprintln!("[lasterm] failed to initialize tray: {}", error);
        }
    }

    // In release mode, spawn the hub sidecar
    #[cfg(not(dev))]
    {
        app.manage(LaunchedHub::default());
        match launch_hub(app.handle()) {
            Ok(port) => eprintln!("[lasterm] hub port resolved to {port}"),
            Err(message) => {
                show_startup_failure_then_exit(
                    app.handle().clone(),
                    messages::STARTUP_HUB_FAILED,
                    message,
                );
                return Ok(());
            }
        }
    }

    // Under `tauri dev` no sidecar is launched: `pnpm dev` runs the hub separately, so
    // there is no child to announce a port. The record that hub wrote is the only thing
    // that knows which port it took — `zero_conf` moves it to 4101-4199 when 4100 is
    // occupied, and assuming 4100 pointed this window at whatever held that port.
    //
    // Reading the record is acceptable here and nowhere else: no sidecar is being
    // adopted, the hub is the developer's own, and a dev build has no cross-user threat
    // model to defend. The release path deliberately does not trust it (#183).
    #[cfg(dev)]
    {
        let runtime = match load_runtime_info() {
            RuntimeLoadResult::Present(runtime) => {
                eprintln!(
                    "[lasterm] dev build: using port {} from the hub's runtime record",
                    runtime.port
                );
                runtime
            }
            RuntimeLoadResult::Absent => {
                return Err(
                    "The dev hub runtime record is missing; refusing to trust an unpinned hub."
                        .into(),
                );
            }
            RuntimeLoadResult::Unreadable(error) => {
                return Err(
                    format!("The dev hub runtime record is not defensible: {error}").into(),
                );
            }
        };
        let spki = runtime.spki.as_deref().ok_or_else(|| {
            "The dev hub runtime record is missing its TLS SPKI; refusing to trust it".to_string()
        })?;
        use base64::Engine;
        let spki = base64::engine::general_purpose::STANDARD
            .decode(spki)
            .map_err(|error| {
                format!("The dev hub runtime record has an invalid TLS SPKI: {error}")
            })?;
        establish_hub_connection(runtime.port, &spki)?;
    }

    // Show the main window (hidden by default in config).
    let main_window = app.get_webview_window("main");
    let background_at_launch = remembered_at_launch();
    let surface_at_launch = window_material::surface_for_host(&background_at_launch);
    if let Some(window) = main_window.as_ref() {
        // A window carrying a material has its webview cleared for it instead:
        // this colour is the see-through window's own.
        #[cfg(target_os = "windows")]
        if matches!(surface_at_launch, WindowSurface::Alpha) {
            set_windows_transparent_background(window)?;
        }
        set_taskbar_icon(window);

        // Enable DevTools in debug builds only
        #[cfg(debug_assertions)]
        window.open_devtools();
    }
    match present_main_window_at_startup(main_window.as_ref()) {
        MainWindowStartupOutcome::Fatal(message) => {
            show_startup_failure_then_exit(
                app.handle().clone(),
                messages::STARTUP_WINDOW_FAILED,
                message,
            );
            return Ok(());
        }
        MainWindowStartupOutcome::Shown {
            focus_error: Some(error),
        } => {
            eprintln!("[lasterm] could not focus the shown main window: {error}");
        }
        MainWindowStartupOutcome::Shown { focus_error: None } => {}
    }

    // The first Store version check runs after the main window shows.
    let store_log_dir = hub_log_dir_in(
        &dirs::data_local_dir().unwrap_or_else(|| std::path::PathBuf::from(".")),
        channel::base_name(),
    );
    store_updates::install(app.handle(), hub_log::for_this_process(&store_log_dir));

    // Only now: a window told its material while hidden loses it as it is
    // shown, and comes up with the plain background it was built with.
    if let Some(window) = main_window.as_ref() {
        if matches!(surface_at_launch, WindowSurface::Material) {
            clear_webview_background(window);
        }
        // Before the page can say it again: a material painted in the wrong
        // tint is the first thing seen of a launch.
        set_window_tone(window, remembered_window_tone());
        if let Err(error) = apply_window_effect(window, &background_at_launch) {
            eprintln!(
                "[lasterm] WARN: cannot apply the window background {background_at_launch}: {error}"
            );
        }
    }

    // Publish the handoff endpoint only after primary setup is complete. Until
    // then a secondary retries the lock and endpoint, so a queued main-thread
    // raise can never time out and run only after its failure was reported.
    instance.raise_listener =
        match start_desktop_raise_listener(app.handle().clone(), &instance.endpoint) {
            Ok(listener) => Some(listener),
            Err(error) => {
                show_startup_failure_then_exit(
                    app.handle().clone(),
                    messages::STARTUP_INSTANCE_FAILED,
                    error,
                );
                return Ok(());
            }
        };
    app.manage(instance);

    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Deliberate recovery only. A mismatch never reaches this path by itself;
    // the user must run the command after independently verifying the new hub.
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--reset-hub-pin")) {
        std::process::exit(report_reset_hub_pin_result(reset_loopback_hub_pin()));
    }
    // A folder from File Explorer (#1236): a refused one opens nothing at all.
    let args: Vec<std::ffi::OsString> = std::env::args_os().collect();
    let folder = match open_folder::startup_decision(&args) {
        open_folder::StartupDecision::Normal => None,
        open_folder::StartupDecision::Open(folder) => Some(folder),
        open_folder::StartupDecision::Exit(code) => std::process::exit(code),
        open_folder::StartupDecision::RefusedExplorerLocation => {
            #[cfg(windows)]
            open_folder::show_unavailable_location();
            std::process::exit(2);
        }
    };
    tauri::Builder::default()
        .manage(explorer_menu::ExplorerMenu::default())
        .manage(display_language::DisplayLanguage::load(
            lasterm_config_dir()
                .ok()
                .map(|directory| directory.join("display-language.json")),
        ))
        // Install the navigation boundary before setup_app constructs the main
        // window from its configuration. It then also applies to every later
        // webview the application creates.
        .plugin(
            tauri::plugin::Builder::<tauri::Wry, ()>::new("webview-navigation-boundary")
                .on_navigation(|webview, url| {
                    let allowed = allows_current_webview_navigation(url);
                    if !allowed {
                        // Without the address: a terminal may have printed it (#1215).
                        eprintln!(
                            "[lasterm] refused webview navigation from {}",
                            webview.label()
                        );
                    }
                    allowed
                })
                .build(),
        )
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_os::init())
        .plugin(tauri_plugin_dialog::init())
        // Resuming an upload after a restart asks for file access, which WebView2
        // otherwise leaves pending for ever (#837).
        .on_permission_request(|webview, kind| {
            let document = webview.url().ok();
            webview_permission_response(kind, document.as_ref(), cfg!(dev))
        })
        // A new document holds no uploads yet, whatever the last one reported.
        .on_page_load(|webview, payload| {
            if webview.label() == "main" && payload.event() == PageLoadEvent::Started {
                webview
                    .state::<display_language::DisplayLanguage>()
                    .document_started();
                webview
                    .state::<explorer_menu::ExplorerMenu>()
                    .document_started();
                update_uploads(webview.app_handle(), |gate| gate.page_started());
                host_tree::document_started();
            }
        })
        // The update commands are routed by their module's one list, through
        // the dispatch the tests install too (STORE-UPDATE-NOTICE, D10).
        .invoke_handler(store_updates::with_update_commands(
            tauri::generate_handler![
                get_hub_auth_token,
                get_hub_port,
                relay_hub_request,
                host_tree::read_host_tree,
                host_tree::cancel_host_tree,
                relay_hub_upload_start,
                relay_hub_upload_chunk,
                relay_hub_upload_finish,
                relay_hub_upload_cancel,
                relay_hub_response_ack,
                relay_hub_response_cancel,
                relay_hub_ws_connect,
                relay_hub_ws_send,
                relay_hub_ws_ack,
                relay_hub_ws_close,
                relay_hub_ws_close_all,
                is_tray_available,
                get_close_behavior,
                set_close_behavior,
                display_language::get_display_language,
                display_language::reconcile_display_language,
                display_language::save_display_language,
                set_shutdown_caller_client_id,
                acknowledge_desktop_close,
                answer_desktop_close,
                cancel_desktop_close,
                pick_and_read_agent_file,
                quit_after_hub_exit,
                confirm_store_update,
                restart_hub_after_exit,
                apply_window_background,
                apply_window_tone,
                restart_desktop,
                set_uploads_in_progress,
                cancel_quit_when_finished,
                pick_download_target,
                download_hub_file_to,
                cancel_hub_download,
                reveal_downloaded,
                download_commands::downloads_state,
                download_commands::take_download_notices,
                download_commands::download_destination,
                download_commands::pick_download_folder,
                download_commands::pick_download_file,
                download_commands::count_download,
                download_commands::start_host_download,
                download_commands::order_download,
                download_commands::set_download_settings,
                download_commands::reveal_download,
                open_logs_folder,
                take_open_folder_requests,
                has_open_folder_requests,
                explorer_menu::get_explorer_menu_visible,
                explorer_menu::set_explorer_menu_visible,
                explorer_menu::get_explorer_profile_publisher,
                explorer_menu::begin_explorer_profile_refresh,
                explorer_menu::publish_explorer_profiles
            ],
        ))
        .on_window_event(|window, event| {
            if window.label() == "main" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    // The close that carries out a decided quit is let through:
                    // holding it back would keep the app running with the hub it
                    // has just stopped.
                    if QUIT_DECIDED.load(Ordering::SeqCst) {
                        return;
                    }
                    api.prevent_close();
                    handle_native_window_close(window.app_handle().clone());
                }
            }
        })
        .setup(move |app| setup_app(app, folder))
        .build(app_context())
        .expect("error while running lasterm")
        .run(|_app, _event| {});
}

// The unit tests' binary, and only it, takes the manifest naming Common
// Controls 6 that build.rs writes: without it, Windows refuses to load a
// binary holding Tauri's app (build.rs, `write_test_manifest`).
#[cfg(all(test, target_env = "msvc"))]
#[link(name = "lasterm_test_manifest", kind = "dylib")]
extern "C" {}

#[cfg(test)]
#[expect(
    clippy::disallowed_methods,
    reason = "the tests build their fixtures by pathname, in temporary directories of their own"
)]
mod tests {
    use super::*;
    use rcgen::PublicKeyData;
    use std::collections::VecDeque;
    use std::sync::atomic::AtomicUsize;
    use std::task::{Context, Poll};

    static INSTANCE_TEST_COUNTER: AtomicU16 = AtomicU16::new(0);

    /// The web client reads these from `ipc-contract.json`: the relay bound, of
    /// which it keeps two free, and the words of a raw-bytes refusal (#822).
    #[test]
    fn the_ipc_contract_the_web_client_reads_is_what_native_enforces() {
        let contract: serde_json::Value =
            serde_json::from_str(include_str!("../ipc-contract.json"))
                .expect("ipc-contract.json parses");
        assert_eq!(
            contract["maxActiveHubRelays"],
            serde_json::json!(MAX_ACTIVE_HUB_RELAYS)
        );
        assert_eq!(
            contract["rawIpcRefusal"],
            serde_json::json!(RAW_IPC_REFUSAL)
        );
    }

    /// A mock app with the two raw-bytes commands registered, and its webview,
    /// through whose IPC a test invokes them as the web client does.
    struct RelayIpc {
        _app: tauri::App<tauri::test::MockRuntime>,
        webview: tauri::WebviewWindow<tauri::test::MockRuntime>,
    }

    impl RelayIpc {
        fn new() -> Self {
            let app = tauri::test::mock_builder()
                .invoke_handler(tauri::generate_handler![
                    relay_hub_upload_chunk,
                    relay_hub_ws_send
                ])
                .build(tauri::test::mock_context(tauri::test::noop_assets()))
                .expect("build the mock app");
            let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
                .build()
                .expect("open the mock webview");
            Self { _app: app, webview }
        }

        /// What `command` answers `body`, `header` naming its upload or relay.
        fn invoke(
            &self,
            command: &str,
            header: (&'static str, u64),
            body: tauri::ipc::InvokeBody,
        ) -> Result<(), serde_json::Value> {
            let mut headers = tauri::http::HeaderMap::new();
            headers.insert(header.0, header.1.into());
            let url = if cfg!(windows) {
                "http://tauri.localhost"
            } else {
                "tauri://localhost"
            };
            tauri::test::get_ipc_response(
                &self.webview,
                tauri::webview::InvokeRequest {
                    cmd: command.into(),
                    callback: tauri::ipc::CallbackFn(0),
                    error: tauri::ipc::CallbackFn(1),
                    url: url.parse().unwrap(),
                    body,
                    headers,
                    invoke_key: tauri::test::INVOKE_KEY.to_string(),
                },
            )
            .map(|_| ())
        }
    }

    /// The update commands of a build that is not the Store's refuse, through
    /// the same dispatch production installs, and touch no Store (#1214, R-1).
    /// A name left out of `COMMANDS` would reach the other handler instead.
    #[test]
    fn update_commands_refuse_when_ineligible() {
        let others = Arc::new(Mutex::new(Vec::<String>::new()));
        let seen = others.clone();
        let app = tauri::test::mock_builder()
            .manage(store_updates::UpdateService::Ineligible(Box::new(
                store_updates::UpdateState::ineligible("0.24.0".into()),
            )))
            .invoke_handler(store_updates::with_update_commands(
                move |invoke: tauri::ipc::Invoke<tauri::test::MockRuntime>| {
                    let command = invoke.message.command().to_string();
                    seen.lock().unwrap().push(command);
                    invoke.resolver.reject("another handler");
                    true
                },
            ))
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("build the mock app");
        let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .expect("open the mock webview");
        let invoke = |command: &str, body: serde_json::Value| {
            let url = if cfg!(windows) {
                "http://tauri.localhost"
            } else {
                "tauri://localhost"
            };
            tauri::test::get_ipc_response(
                &webview,
                tauri::webview::InvokeRequest {
                    cmd: command.into(),
                    callback: tauri::ipc::CallbackFn(0),
                    error: tauri::ipc::CallbackFn(1),
                    url: url.parse().unwrap(),
                    body: tauri::ipc::InvokeBody::Json(body),
                    headers: Default::default(),
                    invoke_key: tauri::test::INVOKE_KEY.to_string(),
                },
            )
            .map(|response| response.deserialize::<serde_json::Value>().unwrap())
        };
        let state = invoke("get_update_state", serde_json::json!({})).expect("the state");
        assert_eq!(
            state,
            serde_json::json!({
                "seq": 1, "eligible": false, "mode": "ask", "runningVersion": "0.24.0",
                "checking": "idle", "wantsDialog": false, "notices": []
            })
        );
        let arguments = serde_json::json!({ "mode": "auto", "key": "k", "noticeId": 1 });
        for command in store_updates::COMMANDS
            .iter()
            .filter(|command| **command != "get_update_state")
        {
            assert_eq!(
                invoke(command, arguments.clone()),
                Err(serde_json::json!("not_store_build")),
                "{command}"
            );
        }
        assert_eq!(
            invoke("get_close_behavior", serde_json::json!({})),
            Err(serde_json::json!("another handler"))
        );
        assert_eq!(
            *others.lock().unwrap(),
            vec!["get_close_behavior".to_string()]
        );
    }

    /// A webview whose IPC cannot carry raw bytes sends them as JSON, and the
    /// web client reloads onto its fallback when it reads the refusal (#822).
    #[test]
    fn an_upload_chunk_is_taken_raw_and_bounded_and_refused_otherwise() {
        use tauri::ipc::InvokeBody::{Json, Raw};
        let ipc = RelayIpc::new();
        let id = NEXT_RELAY_ID.fetch_add(1, Ordering::Relaxed);
        let (sender, receiver) = mpsc::sync_channel(1);
        let (_response_sender, response) = mpsc::channel();
        hub_uploads()
            .lock()
            .unwrap()
            .insert(id, test_upload(sender, response, id));
        let chunk = |body| ipc.invoke("relay_hub_upload_chunk", ("x-lasterm-upload-id", id), body);
        let piped = || match receiver.try_recv() {
            Ok(HubUploadFrame::Data(bytes)) => Some(bytes),
            _ => None,
        };

        let one = chunk(Raw(vec![7]));
        let one_piped = piped();
        let limit = chunk(Raw(vec![8; RELAY_CHUNK_BYTES]));
        let limit_piped = piped();
        let json = chunk(Json(serde_json::json!([1, 2, 3])));
        let empty = chunk(Raw(Vec::new()));
        let over = chunk(Raw(vec![9; RELAY_CHUNK_BYTES + 1]));
        let refused_piped = piped();
        hub_uploads().lock().unwrap().remove(&id);

        assert_eq!(one, Ok(()));
        assert_eq!(one_piped, Some(vec![7]));
        assert_eq!(limit, Ok(()));
        assert!(
            limit_piped == Some(vec![8; RELAY_CHUNK_BYTES]),
            "the whole chunk reached the upload"
        );
        assert_eq!(
            json,
            Err(serde_json::json!(
                "multipart relay chunk must use Tauri raw IPC bytes"
            ))
        );
        let too_big = serde_json::json!("multipart relay chunk exceeds the bounded IPC frame size");
        assert_eq!(empty, Err(too_big.clone()));
        assert_eq!(over, Err(too_big));
        assert!(refused_piped.is_none(), "a refused chunk reaches nothing");
    }

    #[test]
    fn websocket_input_is_taken_raw_and_bounded_and_refused_otherwise_closing_its_relay() {
        use tauri::ipc::InvokeBody::{Json, Raw};
        let ipc = RelayIpc::new();
        // A relay of its own for each body, since a refusal closes it: what the
        // command answers, what it sent the hub, and whether it closed it.
        let send = |body| {
            let id = NEXT_RELAY_ID.fetch_add(1, Ordering::Relaxed);
            let (input, mut input_receiver) = tokio::sync::mpsc::channel(1);
            let (acknowledgement, _acknowledgement_receiver) = tokio::sync::mpsc::channel(1);
            let (close, mut close_receiver) = tokio::sync::mpsc::unbounded_channel();
            hub_ws_relays().lock().unwrap().insert(
                id,
                HubWsRelay {
                    input,
                    acknowledgement,
                    outstanding: Arc::new(Mutex::new(None)),
                    close,
                },
            );
            let answer = ipc.invoke("relay_hub_ws_send", ("x-lasterm-ws-id", id), body);
            let sent = input_receiver.try_recv().ok();
            let closed = close_receiver.try_recv().is_ok();
            hub_ws_relays().lock().unwrap().remove(&id);
            (answer, sent, closed)
        };

        assert_eq!(send(Raw(vec![7])), (Ok(()), Some(vec![7]), false));
        let limit = 104_857_600; // 100 MiB
        let (answer, sent, closed) = send(Raw(vec![8; limit]));
        assert_eq!((answer, closed), (Ok(()), false));
        assert!(
            sent == Some(vec![8; limit]),
            "the whole message reached the hub"
        );
        assert_eq!(
            send(Json(serde_json::json!([1, 2, 3]))),
            (
                Err(serde_json::json!(
                    "WebSocket input must use Tauri raw IPC bytes"
                )),
                None,
                true
            )
        );
        let too_big = serde_json::json!("WebSocket input exceeds the bounded relay message size");
        assert_eq!(send(Raw(Vec::new())), (Err(too_big.clone()), None, true));
        assert_eq!(send(Raw(vec![9; limit + 1])), (Err(too_big), None, true));
    }

    /// DK1: a full native queue holds the next send back until the writer
    /// takes one, and the relay stays open (#1014).
    #[test]
    fn websocket_input_waits_for_room_in_a_full_queue_instead_of_closing_its_relay() {
        use tauri::ipc::InvokeBody::Raw;
        let ipc = RelayIpc::new();
        let id = NEXT_RELAY_ID.fetch_add(1, Ordering::Relaxed);
        let (input, mut input_receiver) = tokio::sync::mpsc::channel(1);
        input
            .try_send(vec![1])
            .expect("the queue takes its first message");
        let (acknowledgement, _acknowledgement_receiver) = tokio::sync::mpsc::channel(1);
        let (close, mut close_receiver) = tokio::sync::mpsc::unbounded_channel();
        hub_ws_relays().lock().unwrap().insert(
            id,
            HubWsRelay {
                input,
                acknowledgement,
                outstanding: Arc::new(Mutex::new(None)),
                close,
            },
        );
        // The writer takes the first message a moment after the send began.
        let writer = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(300));
            let first = input_receiver.blocking_recv();
            let second = input_receiver.blocking_recv();
            (first, second)
        });

        let answer = ipc.invoke("relay_hub_ws_send", ("x-lasterm-ws-id", id), Raw(vec![2]));

        assert_eq!(answer, Ok(()), "the send waited for room");
        assert_eq!(writer.join().unwrap(), (Some(vec![1]), Some(vec![2])));
        assert!(close_receiver.try_recv().is_err(), "the relay stayed open");
        hub_ws_relays().lock().unwrap().remove(&id);
    }

    /// A process that has exited must read as gone.
    ///
    /// The previous probe shelled out to `tasklist`, whose no-match answer is a
    /// sentence in the system's language: unparseable as CSV, indistinguishable
    /// from a failure to read it, and so reported as "still alive" forever.
    #[test]
    fn a_process_that_has_exited_is_not_alive() {
        assert!(
            is_pid_alive(std::process::id()),
            "this very process is alive"
        );

        let program = if cfg!(windows) { "cmd" } else { "/bin/sh" };
        let args: &[&str] = if cfg!(windows) {
            &["/C", "exit"]
        } else {
            &["-c", "exit"]
        };
        let mut child = std::process::Command::new(program)
            .args(args)
            .spawn()
            .expect("spawn a process that exits at once");
        let pid = child.id();
        child.wait().expect("wait for it to exit");

        assert!(!is_pid_alive(pid), "a process that has exited is gone");
    }

    fn test_upload(
        sender: mpsc::SyncSender<HubUploadFrame>,
        response: mpsc::Receiver<HubUploadResponse>,
        _relay_id: u64,
    ) -> Arc<HubUpload> {
        Arc::new(HubUpload {
            pipe: Mutex::new(HubUploadPipe {
                sender: Some(sender),
                phase: HubUploadPhase::Open,
                chunk_in_flight: false,
            }),
            chunk_finished: Condvar::new(),
            response: Mutex::new(Some(response)),
        })
    }

    fn test_identity(relay_id: u64, sequence: u64) -> RelayFrameIdentity {
        RelayFrameIdentity {
            relay_id,
            sequence,
            acknowledgement_token: [9; 16],
        }
    }

    #[test]
    fn reset_hub_pin_failure_returns_a_non_zero_command_status() {
        assert_eq!(
            report_reset_hub_pin_result(Err("store is unreadable".to_string())),
            1
        );
    }

    #[test]
    fn resetting_the_pin_refuses_while_a_desktop_holds_the_instance_lock() {
        let dir = instance_test_dir("reset-pin-running");
        let lock_path = dir.join("desktop.lock");
        let store_path = dir.join("desktop-state").join(HUB_PIN_STORE_FILE);
        record_or_match_hub_pin_after_proof_at(&store_path, LOOPBACK_HUB_PIN_KEY, &[7; 32])
            .unwrap();
        let running = ProcessLock::try_acquire(&lock_path).unwrap().unwrap();

        let error = reset_loopback_hub_pin_at(&lock_path, &store_path).unwrap_err();

        assert!(error.contains("Lasterm is running"), "{error}");
        assert_eq!(
            existing_hub_pin_at(&store_path, LOOPBACK_HUB_PIN_KEY).unwrap(),
            Some(vec![7; 32]),
            "a refused reset leaves the store as it was"
        );
        drop(running);
    }

    #[test]
    fn resetting_the_pin_removes_it_and_releases_the_instance_lock() {
        let dir = instance_test_dir("reset-pin-idle");
        let lock_path = dir.join("desktop.lock");
        let store_path = dir.join("desktop-state").join(HUB_PIN_STORE_FILE);
        record_or_match_hub_pin_after_proof_at(&store_path, LOOPBACK_HUB_PIN_KEY, &[7; 32])
            .unwrap();

        reset_loopback_hub_pin_at(&lock_path, &store_path).unwrap();

        assert_eq!(
            existing_hub_pin_at(&store_path, LOOPBACK_HUB_PIN_KEY).unwrap(),
            None
        );
        assert!(
            ProcessLock::try_acquire(&lock_path).unwrap().is_some(),
            "the next desktop can start once the reset is done"
        );
    }

    #[test]
    fn packaged_navigation_stays_on_the_parsed_app_origin() {
        #[cfg(windows)]
        let packaged_url = "http://tauri.localhost/";
        #[cfg(not(windows))]
        let packaged_url = "tauri://localhost/";

        assert!(allows_webview_navigation(
            &Url::parse(packaged_url).unwrap(),
            false
        ));

        for url in [
            "https://127.0.0.1:4100/",
            "https://tauri.localhost.example.com/",
            "https://evil.example/",
            "javascript:alert(1)",
            "data:text/html,<script>alert(1)</script>",
            "file:///etc/passwd",
            "http://localhost:5173/",
        ] {
            assert!(
                !allows_webview_navigation(&Url::parse(url).unwrap(), false),
                "packaged build accepted {url}"
            );
        }
    }

    #[test]
    fn development_navigation_adds_only_the_configured_vite_origin() {
        assert!(allows_webview_navigation(
            &Url::parse("http://localhost:5173/").unwrap(),
            true
        ));
        assert!(!allows_webview_navigation(
            &Url::parse("http://localhost:5174/").unwrap(),
            true
        ));
        assert!(!allows_webview_navigation(
            &Url::parse("http://localhost.evil.example:5173/").unwrap(),
            true
        ));
    }

    #[test]
    fn shell_navigation_predicate_uses_the_current_build_policy() {
        assert_eq!(
            allows_current_webview_navigation(&Url::parse("http://localhost:5173/").unwrap()),
            cfg!(dev)
        );
    }

    #[test]
    fn shell_new_window_policy_denies_every_target() {
        #[cfg(windows)]
        let packaged_url = "http://tauri.localhost/";
        #[cfg(not(windows))]
        let packaged_url = "tauri://localhost/";

        for url in [
            packaged_url,
            "https://evil.example/",
            "https://127.0.0.1:4100/",
            "about:blank",
        ] {
            assert!(
                !allows_webview_new_window(&Url::parse(url).unwrap()),
                "new-window policy accepted {url}"
            );
        }
    }

    /// File access is granted to the app's own document, and nothing else is
    /// answered: every other kind, and any other document, keeps the default.
    #[test]
    fn file_access_is_allowed_for_the_app_document_only() {
        #[cfg(windows)]
        let packaged_url = "http://tauri.localhost/";
        #[cfg(not(windows))]
        let packaged_url = "tauri://localhost/";
        let packaged = Url::parse(packaged_url).unwrap();
        let vite = Url::parse("http://localhost:5173/").unwrap();

        for development_build in [false, true] {
            assert_eq!(
                webview_permission_response(
                    PermissionKind::FileSystemAccess,
                    Some(&packaged),
                    development_build
                ),
                PermissionResponse::Allow
            );
        }
        // Vite's document is the app's own in a development build only.
        assert_eq!(
            webview_permission_response(PermissionKind::FileSystemAccess, Some(&vite), true),
            PermissionResponse::Allow
        );
        assert_eq!(
            webview_permission_response(PermissionKind::FileSystemAccess, Some(&vite), false),
            PermissionResponse::Default
        );

        for other in [
            "https://tauri.localhost/",
            "http://tauri.localhost:8080/",
            "http://tauri.localhost.example.com/",
            "https://evil.example/",
            "https://127.0.0.1:4100/",
            "about:blank",
            "data:text/html,x",
            "file:///C:/Users/",
        ] {
            assert_eq!(
                webview_permission_response(
                    PermissionKind::FileSystemAccess,
                    Some(&Url::parse(other).unwrap()),
                    true
                ),
                PermissionResponse::Default,
                "file access answered for {other}"
            );
        }
        // A document the webview could not name gets nothing either.
        assert_eq!(
            webview_permission_response(PermissionKind::FileSystemAccess, None, true),
            PermissionResponse::Default
        );

        for kind in [
            PermissionKind::Microphone,
            PermissionKind::Camera,
            PermissionKind::Geolocation,
            PermissionKind::Notifications,
            PermissionKind::ClipboardRead,
            PermissionKind::DisplayCapture,
            PermissionKind::Midi,
            PermissionKind::Sensors,
            PermissionKind::MediaKeySystemAccess,
            PermissionKind::LocalFonts,
            PermissionKind::WindowManagement,
            PermissionKind::PointerLock,
            PermissionKind::AutomaticDownloads,
            PermissionKind::Autoplay,
            PermissionKind::Other,
        ] {
            assert_eq!(
                webview_permission_response(kind, Some(&packaged), false),
                PermissionResponse::Default,
                "{kind} was answered for the app's own document"
            );
        }
    }

    /// Each of the three buttons of "N uploads in progress" gives its answer,
    /// however the dialog reports it, and closing it any other way cancels.
    #[test]
    fn the_uploads_question_reads_each_button() {
        let question = uploads::question(Ending::Quit, 2, 0, false, messages::ENGLISH);
        let custom = |label: &str| MessageDialogResult::Custom(label.to_string());
        assert_eq!(
            uploads_answer(&question, &custom("Quit and resume later")),
            Answer::ResumeLater
        );
        assert_eq!(
            uploads_answer(&question, &custom("Quit when finished")),
            Answer::WhenFinished
        );
        assert_eq!(uploads_answer(&question, &custom("Cancel")), Answer::Cancel);
        assert_eq!(
            uploads_answer(&question, &MessageDialogResult::Yes),
            Answer::ResumeLater
        );
        assert_eq!(
            uploads_answer(&question, &MessageDialogResult::No),
            Answer::WhenFinished
        );
        assert_eq!(
            uploads_answer(&question, &MessageDialogResult::Cancel),
            Answer::Cancel
        );

        let german = uploads::question(Ending::Quit, 2, 0, false, "de");
        let french = uploads::question(Ending::Quit, 2, 0, false, "fr");
        assert_eq!(
            uploads_answer(&german, &custom("Beenden und später fortsetzen")),
            Answer::ResumeLater
        );
        assert_eq!(
            uploads_answer(&german, &custom("Nach Abschluss beenden")),
            Answer::WhenFinished
        );
        assert_eq!(
            uploads_answer(&german, &custom("Abbrechen")),
            Answer::Cancel
        );
        assert_eq!(
            uploads_answer(&french, &custom("Beenden und später fortsetzen")),
            Answer::Cancel
        );
        let ambiguous = uploads::Question {
            cancel: german.resume_later,
            ..german
        };
        assert_eq!(
            uploads_answer(&ambiguous, &custom("Beenden und später fortsetzen")),
            Answer::Cancel
        );
        assert_eq!(
            uploads_answer(&ambiguous, &MessageDialogResult::Yes),
            Answer::Cancel
        );
    }

    #[test]
    fn native_quit_consent_accepts_only_the_shown_affirmative_action() {
        let german = messages::consent_labels("de", [messages::QUIT_ANYWAY, messages::CANCEL]);
        let custom = |label: &str| MessageDialogResult::Custom(label.to_owned());
        assert!(native_prompt_confirmed(german, &custom("Trotzdem beenden")));
        assert!(!native_prompt_confirmed(german, &custom("Quit anyway")));
        assert!(!native_prompt_confirmed(german, &custom("Abbrechen")));
        assert!(!native_prompt_confirmed(
            german,
            &MessageDialogResult::Cancel
        ));
        assert!(!native_prompt_confirmed(
            ["Trotzdem beenden", "Trotzdem beenden"],
            &custom("Trotzdem beenden"),
        ));
    }

    struct TestWindowRaiseTarget {
        label: &'static str,
        unminimize_result: Result<(), String>,
        show_result: Result<(), String>,
        focus_result: Result<(), String>,
        attempts: Mutex<Vec<&'static str>>,
    }

    impl TestWindowRaiseTarget {
        fn new(
            unminimize_result: Result<(), String>,
            show_result: Result<(), String>,
            focus_result: Result<(), String>,
        ) -> Self {
            Self {
                label: "main",
                unminimize_result,
                show_result,
                focus_result,
                attempts: Mutex::new(Vec::new()),
            }
        }

        fn attempts(&self) -> Vec<&'static str> {
            self.attempts.lock().unwrap().clone()
        }
    }

    impl WindowRaiseTarget for TestWindowRaiseTarget {
        fn label(&self) -> &str {
            self.label
        }

        fn unminimize(&self) -> Result<(), String> {
            self.attempts.lock().unwrap().push("unminimize");
            self.unminimize_result.clone()
        }

        fn show(&self) -> Result<(), String> {
            self.attempts.lock().unwrap().push("show");
            self.show_result.clone()
        }

        fn focus(&self) -> Result<(), String> {
            self.attempts.lock().unwrap().push("focus");
            self.focus_result.clone()
        }
    }

    struct FragmentedReader {
        fragments: VecDeque<Vec<u8>>,
    }

    impl FragmentedReader {
        fn new(fragments: impl IntoIterator<Item = Vec<u8>>) -> Self {
            Self {
                fragments: fragments.into_iter().collect(),
            }
        }
    }

    impl Read for FragmentedReader {
        fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
            let Some(fragment) = self.fragments.pop_front() else {
                return Ok(0);
            };
            let used = buffer.len().min(fragment.len());
            buffer[..used].copy_from_slice(&fragment[..used]);
            if used < fragment.len() {
                self.fragments.push_front(fragment[used..].to_vec());
            }
            Ok(used)
        }
    }

    struct InstanceTestDir(PathBuf);

    impl std::ops::Deref for InstanceTestDir {
        type Target = Path;

        fn deref(&self) -> &Self::Target {
            &self.0
        }
    }

    impl AsRef<Path> for InstanceTestDir {
        fn as_ref(&self) -> &Path {
            &self.0
        }
    }

    impl InstanceTestDir {
        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for InstanceTestDir {
        fn drop(&mut self) {
            if let Err(error) = std::fs::remove_dir_all(&self.0) {
                if error.kind() != std::io::ErrorKind::NotFound {
                    eprintln!(
                        "[lasterm] could not remove test directory {}: {error}",
                        self.0.display()
                    );
                }
            }
        }
    }

    fn instance_test_dir(name: &str) -> InstanceTestDir {
        let base = std::env::temp_dir();
        let pid = std::process::id();
        let start = INSTANCE_TEST_COUNTER.fetch_add(1, Ordering::Relaxed);
        for attempt in 0..1024 {
            let path = base.join(format!(
                "lasterm-desktop-instance-{name}-{pid}-{start}-{attempt}"
            ));
            match std::fs::create_dir(&path) {
                Ok(()) => return InstanceTestDir(path),
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(error) => panic!("could not create {}: {error}", path.display()),
            }
        }
        panic!(
            "could not allocate a unique test directory under {}",
            base.display()
        );
    }

    static HUB_CONNECTION_TEST_LOCK: Mutex<()> = Mutex::new(());

    /// Serialises the tests that use the process-wide HUB_CONNECTION and
    /// HUB_PORT. A test that panics poisons the lock and skips its own reset,
    /// so the next one takes the lock anyway and starts from a cleared state:
    /// it reports its own result rather than a PoisonError.
    fn hub_connection_test_guard() -> std::sync::MutexGuard<'static, ()> {
        let guard = HUB_CONNECTION_TEST_LOCK
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        *HUB_CONNECTION
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = None;
        HUB_PORT.store(0, Ordering::Relaxed);
        guard
    }

    #[test]
    fn an_unreachable_peer_reports_every_cause_in_the_chain() {
        #[derive(Debug)]
        struct Layer(&'static str, Option<Box<Layer>>);
        impl std::fmt::Display for Layer {
            fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                formatter.write_str(self.0)
            }
        }
        impl Error for Layer {
            fn source(&self) -> Option<&(dyn Error + 'static)> {
                self.1
                    .as_deref()
                    .map(|cause| cause as &(dyn Error + 'static))
            }
        }

        let error = Layer(
            "error sending request for url (https://127.0.0.1:1/)",
            Some(Box::new(Layer(
                "client error (Connect)",
                Some(Box::new(Layer("connection refused", None))),
            ))),
        );
        assert_eq!(
            error_with_sources(&error),
            "error sending request for url (https://127.0.0.1:1/): client error (Connect): connection refused"
        );
        assert_eq!(error_with_sources(&Layer("alone", None)), "alone");
    }

    #[test]
    fn a_poisoned_hub_connection_lock_still_serialises_the_next_test() {
        let poisoner = std::thread::spawn(|| {
            let _guard = hub_connection_test_guard();
            HUB_PORT.store(4242, Ordering::Relaxed);
            panic!("a test failing while it holds the hub connection lock");
        });
        assert!(poisoner.join().is_err());
        assert!(HUB_CONNECTION_TEST_LOCK.is_poisoned());

        let _guard = hub_connection_test_guard();
        assert_eq!(HUB_PORT.load(Ordering::Relaxed), 0);
    }

    struct TestTlsPeer {
        port: u16,
        /// The request that came, or none when the TLS handshake ended first.
        received_http_request: std::sync::mpsc::Receiver<Option<String>>,
        thread: std::thread::JoinHandle<()>,
    }

    impl TestTlsPeer {
        fn start(key_pair: &rcgen::KeyPair) -> Self {
            Self::answering(
                key_pair,
                b"HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            )
        }

        fn answering(key_pair: &rcgen::KeyPair, answer: &'static [u8]) -> Self {
            use rustls::pki_types::{PrivateKeyDer, PrivatePkcs8KeyDer};
            use rustls::{ServerConfig, ServerConnection, StreamOwned};
            use std::io::{Read, Write};
            use std::net::TcpListener;

            let certificate = rcgen::CertificateParams::new(Vec::<String>::new())
                .unwrap()
                .self_signed(key_pair)
                .unwrap()
                .der()
                .clone();
            let private_key = key_pair.serialize_der();
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let port = listener.local_addr().unwrap().port();
            let (received_http_request_sender, received_http_request) = std::sync::mpsc::channel();
            let thread = std::thread::spawn(move || {
                let config = ServerConfig::builder()
                    .with_no_client_auth()
                    .with_single_cert(
                        vec![certificate],
                        PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(private_key)),
                    )
                    .unwrap();
                let (socket, _) = listener.accept().unwrap();
                socket
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let connection = ServerConnection::new(Arc::new(config)).unwrap();
                let mut tls = StreamOwned::new(connection, socket);
                let mut request = [0_u8; 1024];
                let received = match tls.read(&mut request) {
                    Ok(read) if read > 0 => {
                        Some(String::from_utf8_lossy(&request[..read]).into_owned())
                    }
                    _ => None,
                };
                let answered = received.is_some();
                received_http_request_sender.send(received).unwrap();
                if answered {
                    tls.write_all(answer).unwrap();
                    tls.flush().unwrap();
                }
                let_the_client_close_first(&mut tls.sock);
            });
            Self {
                port,
                received_http_request,
                thread,
            }
        }

        fn assert_http_request(self) -> String {
            let request = self
                .received_http_request
                .recv_timeout(Duration::from_secs(5))
                .unwrap()
                .expect("the peer never received the unauthenticated first-use probe");
            self.thread.join().unwrap();
            request
        }

        fn assert_no_http_request(self) {
            assert!(
                self.received_http_request
                    .recv_timeout(Duration::from_secs(5))
                    .unwrap()
                    .is_none(),
                "a peer with another key received HTTP bytes after TLS rejection"
            );
            self.thread.join().unwrap();
        }
    }

    /// Keep a test peer's socket open until the client closes it. On Windows,
    /// a peer that dropped its socket right after writing the response lost
    /// that response about half the time under the full suite: the client
    /// heard nothing for 19 s, then a connection reset (#349). The client
    /// closes as soon as it has read the response, so this waits a millisecond
    /// or less, and the socket's read timeout bounds it otherwise.
    pub(crate) fn let_the_client_close_first(socket: &mut std::net::TcpStream) {
        let mut sink = [0_u8; 4096];
        while matches!(std::io::Read::read(socket, &mut sink), Ok(read) if read > 0) {}
    }

    fn unused_loopback_port() -> u16 {
        std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port()
    }

    #[cfg(unix)]
    #[test]
    fn group_writable_runtime_directory_is_refused_with_its_path() {
        let dir = instance_test_dir("group-writable");
        let mut permissions = std::fs::metadata(&dir).unwrap().permissions();
        permissions.set_mode(0o770);
        std::fs::set_permissions(&dir, permissions).unwrap();

        let error = prepare_runtime_dir(&dir).unwrap_err();
        assert!(error.contains(&dir.display().to_string()));
        assert!(error.contains("group or other may write"));
    }

    #[cfg(unix)]
    #[test]
    fn relative_runtime_directory_is_refused_and_absent_directory_is_created_securely() {
        assert!(prepare_runtime_dir(Path::new("relative-runtime")).is_err());
        let dir = instance_test_dir("absent");
        let absent = dir.join("missing").join("lasterm");
        prepare_runtime_dir(&absent).unwrap();
        let metadata = std::fs::metadata(&absent).unwrap();
        assert!(metadata.is_dir());
        assert_eq!(metadata.permissions().mode() & 0o777, 0o700);
    }

    #[test]
    fn pin_survives_desktop_and_hub_restart_when_port_changes() {
        let _guard = hub_connection_test_guard();
        let directory = instance_test_dir("pin-restart");
        let store_path = directory.join("desktop-state").join(HUB_PIN_STORE_FILE);
        let key_pair = rcgen::KeyPair::generate().unwrap();
        let announced_spki = key_pair.subject_public_key_info();
        let first_hub = TestTlsPeer::start(&key_pair);
        let first_port = first_hub.port;

        establish_hub_connection_at(&store_path, first_port, &announced_spki).unwrap();
        first_hub.assert_http_request();
        *HUB_CONNECTION.lock().unwrap() = None;
        HUB_PORT.store(0, Ordering::Relaxed);

        let restarted_hub = TestTlsPeer::start(&key_pair);
        assert_ne!(first_port, restarted_hub.port);
        establish_hub_connection_at(&store_path, restarted_hub.port, &announced_spki).unwrap();
        let response = send_relay_hub_request(
            &RelayHubRequest {
                method: "GET".to_string(),
                path: "/".to_string(),
                port: restarted_hub.port,
                headers: Vec::new(),
            },
            None,
        )
        .unwrap();
        assert_eq!(response.status().as_u16(), 204);
        let wrong_port = send_relay_hub_request(
            &RelayHubRequest {
                method: "GET".to_string(),
                path: "/".to_string(),
                port: restarted_hub.port.saturating_add(1),
                headers: Vec::new(),
            },
            None,
        )
        .expect_err("the relay must not redirect a URL to its established port");
        assert!(wrong_port.contains("different hub endpoint"));
        restarted_hub.assert_http_request();

        let store = load_existing_hub_pin_store(&store_path).unwrap().unwrap();
        assert_eq!(
            store.pins.len(),
            1,
            "the port never contributes to the pin key"
        );
        assert_eq!(
            existing_hub_pin_at(&store_path, LOOPBACK_HUB_PIN_KEY).unwrap(),
            Some(announced_spki)
        );
        *HUB_CONNECTION.lock().unwrap() = None;
        HUB_PORT.store(0, Ordering::Relaxed);
    }

    /// Clears the established hub connection when a test ends, failing or not.
    struct ConnectionReset;

    impl Drop for ConnectionReset {
        fn drop(&mut self) {
            if let Ok(mut connection) = HUB_CONNECTION.lock() {
                *connection = None;
            }
        }
    }

    fn establish_for_test(port: u16, spki: Vec<u8>) -> ConnectionReset {
        *HUB_CONNECTION.lock().unwrap() = Some(HubConnection {
            port,
            client: build_pinned_hub_client(spki.clone()).unwrap(),
            expected_spki: spki,
        });
        ConnectionReset
    }

    /// A TLS server with `key_pair` that answers one request with `total`
    /// bytes in `pieces`, `gap` apart.
    fn trickling_tls_hub(
        key_pair: &rcgen::KeyPair,
        total: usize,
        pieces: usize,
        gap: Duration,
    ) -> u16 {
        use rustls::pki_types::{PrivateKeyDer, PrivatePkcs8KeyDer};
        use rustls::{ServerConfig, ServerConnection, StreamOwned};
        use std::io::{Read, Write};
        use std::net::TcpListener;

        let certificate = rcgen::CertificateParams::new(Vec::<String>::new())
            .unwrap()
            .self_signed(key_pair)
            .unwrap()
            .der()
            .clone();
        let private_key = key_pair.serialize_der();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            let config = ServerConfig::builder()
                .with_no_client_auth()
                .with_single_cert(
                    vec![certificate],
                    PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(private_key)),
                )
                .unwrap();
            let Ok((socket, _)) = listener.accept() else {
                return;
            };
            let connection = ServerConnection::new(Arc::new(config)).unwrap();
            let mut tls = StreamOwned::new(connection, socket);
            let mut request = [0_u8; 4096];
            if !matches!(tls.read(&mut request), Ok(read) if read > 0) {
                return;
            }
            let head =
                format!("HTTP/1.1 200 OK\r\nContent-Length: {total}\r\nConnection: close\r\n\r\n");
            if tls
                .write_all(head.as_bytes())
                .and_then(|()| tls.flush())
                .is_err()
            {
                return;
            }
            let piece = vec![9_u8; total / pieces];
            for _ in 0..pieces {
                std::thread::sleep(gap);
                if tls.write_all(&piece).and_then(|()| tls.flush()).is_err() {
                    return;
                }
            }
        });
        port
    }

    fn download_dir(tag: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("lasterm-840-{tag}-{}", downloads::random_hex()));
        #[expect(clippy::disallowed_methods, reason = "a test's own folder")]
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    const MACHINE: &str = "01K1339HOST000000000000001";

    fn fetch_through_endpoint(port: u16, idle: Duration, tag: &str) -> downloads::Outcome {
        let dir = download_dir(tag);
        let (client, url) = logs_endpoint(port, MACHINE, idle).unwrap();
        let job = downloads::FileJob {
            dir,
            name: "f.bin".to_string(),
            partial: None,
            existing_at_dialog: None,
        };
        let cancel = AtomicBool::new(false);
        match downloads::fetch(&client, &url, "token", &cancel).unwrap() {
            Ok(response) => downloads::write_file(
                &job,
                response,
                &cancel,
                |_, _| {},
                |_, _| {},
                &downloads::RealOps,
                || messages::ENGLISH,
            ),
            Err(error) => downloads::Outcome::Failed {
                error: error.to_string(),
                code: None,
            },
        }
    }

    #[test]
    fn read_host_tree_gives_the_hubs_answer_with_its_status() {
        let _guard = hub_connection_test_guard();
        let key_pair = rcgen::KeyPair::generate().unwrap();
        let peer = TestTlsPeer::answering(
            &key_pair,
            b"HTTP/1.1 413 Payload Too Large\r\nContent-Length: 9\r\nConnection: close\r\n\r\n{\"no\": 1}",
        );
        let _reset = establish_for_test(peer.port, key_pair.subject_public_key_info());
        let read = |host: &'static str| {
            let token = async { Ok(Some("THE-BEARER".to_string())) };
            tauri::async_runtime::block_on(host_tree::read(host, "/srv/a b&c", "R1", token))
        };
        // An id that would leave its place in the URL is refused before any request.
        let refused = read("../hosts").unwrap_err();
        assert!(refused.starts_with("INVALID_HOST"), "{refused}");
        // 413 is 0x01 0x9D.
        assert_eq!(
            read("01K840HOST0000000000000001").unwrap(),
            b"\x01\x9d{\"no\": 1}"
        );
        let head = peer.assert_http_request();
        assert_eq!(
            head.lines().next(),
            Some("GET /api/hosts/01K840HOST0000000000000001/files/tree?path=%2Fsrv%2Fa+b%26c HTTP/1.1")
        );
        assert!(head
            .lines()
            .any(|line| line.eq_ignore_ascii_case("authorization: Bearer THE-BEARER")));
    }

    /// The hub that never answers stands for one that reads a large folder.
    #[test]
    fn read_host_tree_ends_when_the_page_leaves_it() {
        // Nothing else ends it: neither a minute without a byte nor the page's 25 s.
        assert_eq!(host_tree::NO_ANSWER_LIMIT, Duration::from_secs(86_400));
        let _guard = hub_connection_test_guard();
        let hub = install_silent_hub();
        let read = |id: &'static str| async move {
            let token = async { Ok(Some("T".to_string())) };
            host_tree::read("01K840HOST0000000000000001", "/x", id, token).await
        };
        tauri::async_runtime::block_on(async {
            let soon = Duration::from_millis(300);
            let mut reading = std::pin::pin!(read("R2"));
            // Another reading's end is not its own.
            host_tree::cancel_host_tree("R3".into()).await.unwrap();
            assert!(tokio::time::timeout(soon, &mut reading).await.is_err());
            host_tree::cancel_host_tree("R2".into()).await.unwrap();
            let ended = tokio::time::timeout(Duration::from_secs(5), reading).await;
            assert_eq!(ended.unwrap(), Err("cancelled".to_string()));
            // The end can be taken before the reading that it is for.
            let ended = tokio::time::timeout(Duration::from_secs(5), read("R3")).await;
            assert_eq!(ended.unwrap(), Err("cancelled".to_string()));
            // A page that is loaded again says nothing of what the last one read.
            let mut reading = std::pin::pin!(read("R4"));
            assert!(tokio::time::timeout(soon, &mut reading).await.is_err());
            host_tree::document_started();
            let ended = tokio::time::timeout(Duration::from_secs(5), reading).await;
            assert_eq!(ended.unwrap(), Err("cancelled".to_string()));
        });
        drop(hub);
        *HUB_CONNECTION.lock().unwrap() = None;
    }

    #[test]
    fn logs_endpoint_keeps_to_the_pinned_hub() {
        let _guard = hub_connection_test_guard();
        let pinned = rcgen::KeyPair::generate().unwrap();
        let impostor = rcgen::KeyPair::generate().unwrap();
        let peer = TestTlsPeer::start(&impostor);
        let port = peer.port;
        let _reset = establish_for_test(port, pinned.subject_public_key_info());
        // Another port than the hub's: refused before any request.
        let error =
            logs_endpoint(port.saturating_add(1), MACHINE, downloads::IDLE_LIMIT).unwrap_err();
        assert!(error.contains("different hub endpoint"), "{error}");
        // A hub presenting another key: the TLS handshake fails, nothing is read.
        let (client, url) = logs_endpoint(port, MACHINE, downloads::IDLE_LIMIT).unwrap();
        assert!(
            url.ends_with("/api/logs/machines/01K1339HOST000000000000001/content"),
            "{url}"
        );
        let error = downloads::fetch(&client, &url, "token", &AtomicBool::new(false))
            .unwrap()
            .err()
            .expect("another key must be refused");
        assert!(
            error_chain_has_spki_mismatch(&error),
            "{}",
            error_with_sources(&error)
        );
        drop(peer);
    }

    #[test]
    fn download_of_a_machines_logs_asks_their_route_with_the_bearer_alone() {
        let _guard = hub_connection_test_guard();
        let key_pair = rcgen::KeyPair::generate().unwrap();
        let peer = TestTlsPeer::start(&key_pair);
        let port = peer.port;
        let _reset = establish_for_test(port, key_pair.subject_public_key_info());
        // As the page sends it.
        let asked = |machine: &str| -> DownloadFileRequest {
            serde_json::from_value(serde_json::json!({
                "download_id": "d1339", "item_id": "1", "root_id": "R", "rel_path": "logs.zip",
                "machine_id": machine, "port": port
            }))
            .unwrap()
        };
        let request = asked("01K1339HOST000000000000001");
        let (client, url) =
            logs_endpoint(request.port, &request.machine_id, downloads::IDLE_LIMIT).unwrap();
        drop(downloads::fetch(
            &client,
            &url,
            "THE-BEARER",
            &AtomicBool::new(false),
        ));
        drop(client);
        let head = peer.assert_http_request();
        assert_eq!(
            head.lines().next(),
            Some("GET /api/logs/machines/01K1339HOST000000000000001/content HTTP/1.1")
        );
        assert!(
            head.lines()
                .any(|line| line.eq_ignore_ascii_case("authorization: Bearer THE-BEARER")),
            "no bearer"
        );
        // A machine is named by its id: no other route can be reached.
        for refused in ["", "../hosts", "a/b", "a?x=1", "https://elsewhere.test/"] {
            let error = logs_endpoint(port, &asked(refused).machine_id, downloads::IDLE_LIMIT)
                .err()
                .unwrap();
            assert!(error.starts_with("INVALID_HOST"), "{refused}: {error}");
        }
    }

    #[test]
    fn the_logs_asked_by_the_page_go_from_their_route_to_the_chosen_folder() {
        use tauri::Listener;
        let _guard = hub_connection_test_guard();
        let key_pair = rcgen::KeyPair::generate().unwrap();
        // The hub gives the logs without a length.
        let peer = TestTlsPeer::answering(
            &key_pair,
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n3\r\nPK1\r\n0\r\n\r\n",
        );
        let _reset = establish_for_test(peer.port, key_pair.subject_public_key_info());
        let dir = tempfile_dir("logs");
        let root_id = "R1339-logs".to_string();
        download_roots().lock().unwrap().insert(
            root_id.clone(),
            DownloadRoot {
                dir: dir.clone(),
                existing: None,
            },
        );
        let asked = serde_json::json!({
            "download_id": "d1339", "item_id": "logs", "root_id": root_id,
            "rel_path": "saved", "machine_id": MACHINE, "port": peer.port
        });
        let app = tauri::test::mock_app();
        let (told, ended) = std::sync::mpsc::channel();
        app.listen("download-ended", move |event| {
            let _ = told.send(event.payload().to_string());
        });
        start_download(
            app.handle().clone(),
            serde_json::from_value(asked).unwrap(),
            || Ok(Some("THE-BEARER".into())),
        )
        .unwrap();
        let end = ended.recv_timeout(downloads::IDLE_LIMIT).unwrap();
        let end: serde_json::Value = serde_json::from_str(&end).unwrap();
        assert_eq!(end["outcome"], "done", "{end}");
        let head = peer.assert_http_request();
        assert_eq!(
            head.lines().next(),
            Some("GET /api/logs/machines/01K1339HOST000000000000001/content HTTP/1.1")
        );
        assert!(
            head.lines()
                .any(|line| line.eq_ignore_ascii_case("authorization: Bearer THE-BEARER")),
            "no bearer"
        );
        assert_eq!(std::fs::read(dir.join("saved")).unwrap(), b"PK1");
        download_roots().lock().unwrap().remove(&root_id);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    fn tempfile_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("lasterm-1339-{label}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn logs_endpoint_has_no_total_timeout() {
        let _guard = hub_connection_test_guard();
        assert_eq!(downloads::IDLE_LIMIT, Duration::from_secs(60));
        let key_pair = rcgen::KeyPair::generate().unwrap();
        // Four pieces 400 ms apart: 1.6 s in all, past a 1 s limit on each wait.
        let port = trickling_tls_hub(&key_pair, 4000, 4, Duration::from_millis(400));
        let _reset = establish_for_test(port, key_pair.subject_public_key_info());
        let steady = fetch_through_endpoint(port, Duration::from_secs(1), "steady-tls");
        assert!(
            matches!(steady, downloads::Outcome::Done { .. }),
            "{steady:?}"
        );
        // One piece after 1.5 s of silence: the wait for bytes gives up.
        let port = trickling_tls_hub(&key_pair, 4000, 1, Duration::from_millis(1500));
        let _reset = establish_for_test(port, key_pair.subject_public_key_info());
        let idle = fetch_through_endpoint(port, Duration::from_secs(1), "idle-tls");
        assert!(
            matches!(idle, downloads::Outcome::Failed { .. }),
            "{idle:?}"
        );
    }

    #[test]
    fn download_commands_refuse_what_phase_a_does_not_write() {
        assert!(checked_rel_path("report.pdf").is_ok());
        for refused in ["a/b", "..", ".", ""] {
            assert!(checked_rel_path(refused).is_err(), "{refused:?}");
        }
        if cfg!(windows) {
            assert!(checked_rel_path("a:b").is_err());
            assert!(checked_rel_path("a\\b").is_err());
        } else {
            // One name on Linux, as its file system holds it.
            assert!(checked_rel_path("report\\2026.txt").is_ok());
        }
        let error = download_root("0000000000000000").err().unwrap();
        assert!(error.starts_with("UNKNOWN_ROOT"), "{error}");
    }

    /// The hub's answer of a body, for `run_download`.
    struct HubAnswer(std::io::Cursor<Vec<u8>>);

    impl std::io::Read for HubAnswer {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            std::io::Read::read(&mut self.0, buf)
        }
    }

    impl downloads::Source for HubAnswer {
        fn status(&self) -> u16 {
            200
        }
        fn content_length(&self) -> Option<u64> {
            Some(self.0.get_ref().len() as u64)
        }
        fn etag(&self) -> Option<String> {
            Some("\"614400-ms1\"".to_string())
        }
    }

    #[test]
    fn download_sends_no_bytes_to_page() {
        // A body the payloads could not hold by chance: 600 KiB of a counter.
        let body: Vec<u8> = (0..614_400_u32).map(|i| (i % 251) as u8 ^ 0x5a).collect();
        let dir = download_dir("no-bytes");
        let job = downloads::FileJob {
            dir: dir.clone(),
            name: "f.bin".to_string(),
            partial: None,
            existing_at_dialog: None,
        };
        let key = ("d840".to_string(), "9".to_string());
        let seen = std::sync::Mutex::new(Vec::<(String, String)>::new());
        run_download(
            &job,
            Ok(HubAnswer(std::io::Cursor::new(body.clone()))),
            &AtomicBool::new(false),
            &key,
            || messages::ENGLISH,
            &|event, payload| {
                seen.lock()
                    .unwrap()
                    .push((event.to_string(), payload.to_string()))
            },
        );
        let seen = seen.into_inner().unwrap();
        let names: Vec<&str> = seen.iter().map(|(name, _)| name.as_str()).collect();
        assert_eq!(names.first(), Some(&"download-started"));
        assert_eq!(names.last(), Some(&"download-ended"));
        assert!(
            names[1..names.len() - 1]
                .iter()
                .all(|name| *name == "download-progress"),
            "{names:?}"
        );
        // No payload holds a run of the file, as text or as numbers.
        let window = &body[1000..1032];
        let as_numbers = window
            .iter()
            .map(u8::to_string)
            .collect::<Vec<_>>()
            .join(",");
        let as_text = String::from_utf8_lossy(window).into_owned();
        for (name, payload) in &seen {
            assert!(
                payload.len() < 512,
                "{name} carries {} bytes",
                payload.len()
            );
            assert!(
                !payload.contains(&as_numbers),
                "{name} holds the file's bytes"
            );
            assert!(!payload.contains(&as_text), "{name} holds the file's bytes");
        }
        #[expect(clippy::disallowed_methods, reason = "a test's own folder")]
        let written = std::fs::read(dir.join("f.bin")).unwrap();
        assert_eq!(written, body);
    }

    #[test]
    fn localized_native_download_emits_connection_error_with_its_diagnostic() {
        let job = downloads::FileJob {
            dir: PathBuf::new(),
            name: "f.bin".to_string(),
            partial: None,
            existing_at_dialog: None,
        };
        let seen = std::sync::Mutex::new(Vec::new());
        run_download(
            &job,
            Err::<HubAnswer, _>("os error 10061".into()),
            &AtomicBool::new(false),
            &("d840".into(), "9".into()),
            || "fr",
            &|event, payload| seen.lock().unwrap().push((event.to_owned(), payload)),
        );
        assert_eq!(
            seen.into_inner().unwrap(),
            vec![(
                "download-ended".into(),
                serde_json::json!({
                    "download_id": "d840", "item_id": "9", "outcome": "failed",
                    "error": "Impossible de joindre le hub : os error 10061", "code": null
                }),
            )]
        );
    }

    #[test]
    fn download_items_are_claimed_once_and_cancelled_alone() {
        let first = ("d840".to_string(), "1".to_string());
        let second = ("d840".to_string(), "2".to_string());
        struct Release(Vec<(String, String)>);
        impl Drop for Release {
            fn drop(&mut self) {
                let mut running = running_downloads_map().lock().unwrap();
                for key in &self.0 {
                    running.remove(key);
                }
            }
        }
        let one = claim_download(first.clone()).unwrap();
        let two = claim_download(second.clone()).unwrap();
        let _release = Release(vec![first.clone(), second.clone()]);
        let again = claim_download(first.clone()).unwrap_err();
        assert!(again.starts_with("DOWNLOAD_RUNNING"), "{again}");
        assert_eq!(cancel_running("d840", Some("2")).unwrap(), 1);
        assert!(!one.load(Ordering::SeqCst));
        assert!(two.load(Ordering::SeqCst));
        assert_eq!(cancel_running("d840", None).unwrap(), 2);
        assert!(one.load(Ordering::SeqCst));
    }

    #[test]
    fn first_pin_is_persisted_only_after_a_live_peer_proves_the_announced_key() {
        let _guard = hub_connection_test_guard();
        let directory = instance_test_dir("first-pin-live-peer");
        let store_path = directory.join("desktop-state").join(HUB_PIN_STORE_FILE);
        let key_pair = rcgen::KeyPair::generate().unwrap();
        let peer = TestTlsPeer::start(&key_pair);
        let announced_spki = key_pair.subject_public_key_info();

        establish_hub_connection_at(&store_path, peer.port, &announced_spki).unwrap();
        peer.assert_http_request();

        let store = load_existing_hub_pin_store(&store_path).unwrap().unwrap();
        assert_eq!(
            store.pins.len(),
            1,
            "the successful first use writes one pin"
        );
        assert_eq!(
            existing_hub_pin_at(&store_path, LOOPBACK_HUB_PIN_KEY).unwrap(),
            Some(announced_spki)
        );
        *HUB_CONNECTION.lock().unwrap() = None;
        HUB_PORT.store(0, Ordering::Relaxed);
    }

    /// Answer `count` plain HTTP connections, one request each, with `respond(path)`,
    /// and report the paths requested. Each socket stays open until the client closes
    /// it, as the TLS test peers do (#349).
    fn serve_http(
        listener: std::net::TcpListener,
        count: usize,
        respond: fn(&str) -> String,
    ) -> std::thread::JoinHandle<Vec<String>> {
        use std::io::{Read, Write};
        std::thread::spawn(move || {
            let mut paths = Vec::new();
            for _ in 0..count {
                let (mut socket, _) = listener.accept().unwrap();
                socket
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut request = Vec::new();
                let mut buffer = [0_u8; 1024];
                while !request.windows(4).any(|w| w == b"\r\n\r\n") {
                    let read = socket.read(&mut buffer).unwrap();
                    if read == 0 {
                        break;
                    }
                    request.extend_from_slice(&buffer[..read]);
                }
                let line = String::from_utf8_lossy(&request)
                    .lines()
                    .next()
                    .unwrap_or("")
                    .to_string();
                let path = line.split_whitespace().nth(1).unwrap_or("").to_string();
                socket.write_all(respond(&path).as_bytes()).unwrap();
                let_the_client_close_first(&mut socket);
                paths.push(path);
            }
            paths
        })
    }

    fn redirect_test_client() -> reqwest::blocking::Client {
        reqwest::blocking::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(10))
            .redirect(same_endpoint_redirects())
            .build()
            .unwrap()
    }

    #[test]
    fn a_redirect_to_another_endpoint_is_refused_and_never_sent() {
        let origin = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let elsewhere = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let origin_port = origin.local_addr().unwrap().port();
        let elsewhere_port = elsewhere.local_addr().unwrap().port();
        static ELSEWHERE: std::sync::OnceLock<u16> = std::sync::OnceLock::new();
        ELSEWHERE.set(elsewhere_port).unwrap();
        let server = serve_http(origin, 1, |_| {
            format!(
                "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{}/stolen\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                ELSEWHERE.get().unwrap()
            )
        });

        let error = redirect_test_client()
            .get(format!("http://127.0.0.1:{origin_port}/start"))
            .send()
            .expect_err("a redirect to another port must not be followed");
        assert_eq!(server.join().unwrap(), vec!["/start".to_string()]);

        // Mutation caught: reqwest's default policy followed it and sent the request on.
        assert!(
            format!("{error:?}").contains("another endpoint"),
            "error: {error:?}"
        );
        elsewhere.set_nonblocking(true).unwrap();
        assert_eq!(
            elsewhere.accept().map(|_| ()).unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock,
            "the other endpoint must never be contacted"
        );
    }

    #[test]
    fn a_redirect_back_to_the_same_endpoint_is_followed() {
        let origin = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = origin.local_addr().unwrap().port();
        let server = serve_http(origin, 2, |path| {
            if path == "/start" {
                "HTTP/1.1 302 Found\r\nLocation: /final\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string()
            } else {
                "HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\ndone".to_string()
            }
        });

        let response = redirect_test_client()
            .get(format!("http://127.0.0.1:{port}/start"))
            .send()
            .unwrap();
        assert_eq!(response.status().as_u16(), 200);
        assert_eq!(response.text().unwrap(), "done");
        assert_eq!(
            server.join().unwrap(),
            vec!["/start".to_string(), "/final".to_string()]
        );
    }

    #[test]
    fn a_failed_fill_removes_the_partial_file() {
        let dir = instance_test_dir("partial-pin-file");
        let directory = lasterm_protected_fs::open_directory(&dir, true, 0o700).unwrap();
        let name =
            lasterm_protected_fs::LeafName::new(std::ffi::OsStr::new("partial.tmp")).unwrap();

        let error = create_then_fill(&directory, &name, |file| {
            file.write_all(b"half a pin store")?;
            Err(std::io::Error::other("disk full"))
        })
        .unwrap_err();

        // Mutation caught: returning on the fill error without removing the leaf
        // left a partial pin file behind (#223).
        assert_eq!(error.to_string(), "disk full");
        assert!(
            !dir.join("partial.tmp").exists(),
            "a failed write must not leave its temporary file"
        );
    }

    #[test]
    fn unreachable_first_use_leaves_the_store_empty() {
        let directory = instance_test_dir("first-pin-unreachable");
        let store_path = directory.join("desktop-state").join(HUB_PIN_STORE_FILE);
        let announced_spki = rcgen::KeyPair::generate()
            .unwrap()
            .subject_public_key_info();

        let error =
            establish_hub_connection_at(&store_path, unused_loopback_port(), &announced_spki)
                .unwrap_err();

        assert!(error.contains("could not be reached"), "error: {error}");
        assert!(
            !store_path.exists() && !store_path.parent().unwrap().exists(),
            "an unreachable peer must not cause a durable pin-store write"
        );
    }

    #[test]
    fn different_first_use_peer_leaves_the_store_empty() {
        let directory = instance_test_dir("first-pin-different-peer");
        let store_path = directory.join("desktop-state").join(HUB_PIN_STORE_FILE);
        let announced_key_pair = rcgen::KeyPair::generate().unwrap();
        let peer_key_pair = rcgen::KeyPair::generate().unwrap();
        let peer = TestTlsPeer::start(&peer_key_pair);

        let error = establish_hub_connection_at(
            &store_path,
            peer.port,
            &announced_key_pair.subject_public_key_info(),
        )
        .unwrap_err();

        assert!(
            error.contains("presented another TLS key"),
            "error: {error}; debug: {error:?}"
        );
        assert!(
            !store_path.exists() && !store_path.parent().unwrap().exists(),
            "a different peer key must not enter the pin store"
        );
        peer.assert_no_http_request();
    }

    #[test]
    fn malformed_first_use_record_leaves_the_store_empty() {
        let directory = instance_test_dir("first-pin-malformed-record");
        let store_path = directory.join("desktop-state").join(HUB_PIN_STORE_FILE);

        let error = establish_hub_connection_at(&store_path, 4444, &[1, 2, 3]).unwrap_err();

        assert!(
            error.contains("runtime record has a malformed TLS SPKI"),
            "error: {error}"
        );
        assert!(
            !store_path.exists() && !store_path.parent().unwrap().exists(),
            "a malformed record must not create a pin store"
        );
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn relative_xdg_config_home_is_ignored_and_uses_the_default() {
        use std::os::unix::fs::PermissionsExt;

        let directory = instance_test_dir("relative-xdg-config-home");
        let home = directory.join("home");
        std::fs::create_dir(&home).expect("create temporary home directory");
        let config_dir = unix_lasterm_config_dir_for_environment(
            Some(std::ffi::OsStr::new("relative-config/.")),
            Some(home.as_os_str()),
            "lasterm",
        )
        .expect("ignore relative XDG_CONFIG_HOME");
        assert_eq!(config_dir, home.join(".config/lasterm"));
        assert_ne!(config_dir, directory.join("relative-config/lasterm"));
        assert!(
            !config_dir.exists(),
            "the XDG default need not exist before the protected read"
        );

        std::fs::create_dir_all(&config_dir).expect("create default config directory");
        std::fs::set_permissions(&config_dir, std::fs::Permissions::from_mode(0o700))
            .expect("make config directory owner-only");
        let token = "a".repeat(64);
        let auth_path = config_dir.join("auth.json");
        std::fs::write(&auth_path, format!(r#"{{"token":"{token}"}}"#))
            .expect("write protected auth file");
        std::fs::set_permissions(&auth_path, std::fs::Permissions::from_mode(0o600))
            .expect("make auth file owner-only");

        assert_eq!(
            read_hub_auth_token_from_config_dir(Ok(config_dir)),
            Ok(Some(token)),
            "the protected reader accepts the specified default config path"
        );
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn absolute_xdg_config_home_is_used() {
        let directory = instance_test_dir("absolute-xdg-config-home");

        assert_eq!(
            unix_lasterm_config_dir_for_environment(
                Some(directory.path().as_os_str()),
                None,
                "lasterm"
            )
            .expect("use absolute XDG_CONFIG_HOME"),
            directory.join("lasterm")
        );
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn relative_home_without_xdg_is_refused() {
        let home = std::ffi::OsStr::new("relative-home");

        assert!(
            unix_lasterm_config_dir_for_environment(None, Some(home), "lasterm").is_err(),
            "a relative HOME must not resolve a configuration directory"
        );
        assert!(
            unix_lasterm_state_dir_for_environment(None, Some(home), "lasterm").is_err(),
            "a relative HOME must not resolve a state directory"
        );
    }

    #[cfg(unix)]
    #[test]
    fn writable_runtime_parent_authorizes_no_pin_or_connection() {
        let directory = instance_test_dir("runtime-writable-parent");
        let state_dir = directory.join("state");
        std::fs::create_dir(&state_dir).unwrap();
        std::fs::write(
            state_dir.join("runtime.json"),
            r#"{"port":4100,"spki":"AQID"}"#,
        )
        .unwrap();
        let mut permissions = std::fs::metadata(&state_dir).unwrap().permissions();
        permissions.set_mode(0o777);
        std::fs::set_permissions(&state_dir, permissions).unwrap();

        assert!(matches!(
            load_runtime_info_at(&state_dir.join("runtime.json")),
            RuntimeLoadResult::Unreadable(_)
        ));
        // The rejected record never gets as far as the first-use TLS proof;
        // no desktop pin-store directory exists and no connection can be set.
        assert!(!directory.join("desktop-state").exists());
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_runtime_record_authorizes_no_pin_or_connection() {
        use std::os::unix::fs::symlink;

        let directory = instance_test_dir("runtime-symlink");
        let state_dir = directory.join("state");
        std::fs::create_dir(&state_dir).unwrap();
        let target = directory.join("runtime-target.json");
        std::fs::write(&target, r#"{"port":4100,"spki":"AQID"}"#).unwrap();
        let mut target_permissions = std::fs::metadata(&target).unwrap().permissions();
        target_permissions.set_mode(0o600);
        std::fs::set_permissions(&target, target_permissions).unwrap();
        symlink(&target, state_dir.join("runtime.json")).unwrap();

        assert!(matches!(
            load_runtime_info_at(&state_dir.join("runtime.json")),
            RuntimeLoadResult::Unreadable(_)
        ));
    }

    #[cfg(unix)]
    #[test]
    fn hub_auth_requires_the_strict_protected_file_policy() {
        use std::os::unix::fs::PermissionsExt;

        let directory = instance_test_dir("hub-auth-permissions");
        let token = "a".repeat(64);
        let auth_contents = format!(r#"{{"token":"{token}"}}"#);

        let private_config_dir = directory.join("private-config");
        std::fs::create_dir(&private_config_dir).unwrap();
        std::fs::set_permissions(&private_config_dir, std::fs::Permissions::from_mode(0o700))
            .unwrap();
        let private_auth_path = private_config_dir.join("auth.json");
        std::fs::write(&private_auth_path, &auth_contents).unwrap();
        std::fs::set_permissions(&private_auth_path, std::fs::Permissions::from_mode(0o600))
            .unwrap();
        assert_eq!(
            read_hub_auth_token_at(&private_config_dir),
            Some(token.clone())
        );
        std::fs::set_permissions(&private_auth_path, std::fs::Permissions::from_mode(0o640))
            .unwrap();
        assert_eq!(read_hub_auth_token_at(&private_config_dir), None);
        std::fs::set_permissions(&private_auth_path, std::fs::Permissions::from_mode(0o644))
            .unwrap();
        assert_eq!(read_hub_auth_token_at(&private_config_dir), None);
        std::fs::set_permissions(&private_auth_path, std::fs::Permissions::from_mode(0o600))
            .unwrap();
        std::fs::set_permissions(&private_config_dir, std::fs::Permissions::from_mode(0o770))
            .unwrap();
        assert_eq!(read_hub_auth_token_at(&private_config_dir), None);
    }

    #[cfg(unix)]
    #[test]
    fn strict_protected_files_reject_a_group_writable_parent() {
        use std::os::unix::fs::PermissionsExt;

        let directory = instance_test_dir("strict-protected-parent-permissions");
        let protected_dir = directory.join("group-writable");
        std::fs::create_dir(&protected_dir).unwrap();

        let runtime_path = protected_dir.join("runtime.json");
        std::fs::write(&runtime_path, r#"{"port":4100,"spki":"AQID"}"#).unwrap();
        std::fs::set_permissions(&runtime_path, std::fs::Permissions::from_mode(0o600)).unwrap();

        let auth_path = protected_dir.join("auth.json");
        let token = "a".repeat(64);
        std::fs::write(&auth_path, format!(r#"{{"token":"{token}"}}"#)).unwrap();
        std::fs::set_permissions(&auth_path, std::fs::Permissions::from_mode(0o600)).unwrap();

        let pin_store_path = protected_dir.join(HUB_PIN_STORE_FILE);
        std::fs::write(&pin_store_path, r#"{"pins":{}}"#).unwrap();
        std::fs::set_permissions(&pin_store_path, std::fs::Permissions::from_mode(0o600)).unwrap();

        std::fs::set_permissions(&protected_dir, std::fs::Permissions::from_mode(0o770)).unwrap();

        assert!(matches!(
            load_runtime_info_at(&runtime_path),
            RuntimeLoadResult::Unreadable(_)
        ));
        assert_eq!(read_hub_auth_token_at(&protected_dir), None);
        assert!(load_existing_hub_pin_store(&pin_store_path).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn protected_runtime_parent_accepts_0755_and_refuses_0770() {
        use std::os::unix::fs::PermissionsExt;

        let directory = instance_test_dir("protected-runtime-parent-permissions");
        let protected_dir = directory.join("protected");
        std::fs::create_dir(&protected_dir).unwrap();
        std::fs::set_permissions(&protected_dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        let metadata = std::fs::metadata(&protected_dir).unwrap();
        validate_runtime_dir(&protected_dir, &metadata)
            .expect("0755 is not group- or other-writable");

        std::fs::set_permissions(&protected_dir, std::fs::Permissions::from_mode(0o770)).unwrap();
        let metadata = std::fs::metadata(&protected_dir).unwrap();
        let error = validate_runtime_dir(&protected_dir, &metadata)
            .expect_err("0770 grants group write and must be refused");
        assert!(error.contains("group or other may write"), "error: {error}");
    }

    #[cfg(unix)]
    #[test]
    fn protected_paths_through_a_symlinked_parent_are_refused() {
        use std::os::unix::fs::symlink;

        let directory = instance_test_dir("runtime-parent-symlink");
        let state_dir = directory.join("state");
        std::fs::create_dir(&state_dir).unwrap();
        let runtime = state_dir.join("runtime.json");
        std::fs::write(&runtime, r#"{"port":4100,"spki":"AQID"}"#).unwrap();
        let mut permissions = std::fs::metadata(&runtime).unwrap().permissions();
        permissions.set_mode(0o600);
        std::fs::set_permissions(&runtime, permissions).unwrap();
        let auth = state_dir.join("auth.json");
        let token = "a".repeat(64);
        std::fs::write(&auth, format!(r#"{{"token":"{token}"}}"#)).unwrap();
        let mut permissions = std::fs::metadata(&auth).unwrap().permissions();
        permissions.set_mode(0o600);
        std::fs::set_permissions(&auth, permissions).unwrap();
        let linked_state_dir = directory.join("state-link");
        symlink(&state_dir, &linked_state_dir).unwrap();

        assert!(matches!(
            load_runtime_info_at(&linked_state_dir.join("runtime.json")),
            RuntimeLoadResult::Unreadable(_)
        ));
        assert_eq!(read_hub_auth_token_at(&linked_state_dir), None);
    }

    #[cfg(windows)]
    #[test]
    fn windows_protected_file_rejects_a_leaf_reparse_point() {
        use std::os::windows::fs::symlink_file;

        let directory = instance_test_dir("windows-protected-file-reparse-point");
        let target = directory.join("target.json");
        let protected = directory.join("protected.json");
        std::fs::write(&target, r#"{"port":4100,"spki":"AQID"}"#).expect("write reparse target");
        symlink_file(&target, &protected).expect("create protected-file reparse point");

        let error = read_protected_file(&protected)
            .expect_err("the protected reader rejects a leaf reparse point");
        assert!(error.contains("reparse point"));
    }

    #[cfg(windows)]
    #[test]
    fn windows_missing_pin_store_grandparent_is_an_absent_pin() {
        let directory = instance_test_dir("windows-missing-pin-store-grandparent");
        let pin_store_path = directory
            .join("lasterm")
            .join("identity")
            .join(HUB_PIN_STORE_FILE);

        assert!(load_existing_hub_pin_store(&pin_store_path)
            .expect("an empty profile has no existing hub pin")
            .is_none());
    }

    #[test]
    fn windows_local_app_data_absent_or_empty_is_refused() {
        for local_app_data in [None, Some(std::ffi::OsString::new())] {
            let error = windows_desktop_instance_lock_path(local_app_data, "lasterm").unwrap_err();
            assert!(error.contains("LOCALAPPDATA"));
        }
    }

    #[test]
    fn relative_app_data_is_refused_with_its_variable_name() {
        let error = windows_lasterm_config_dir_for_environment(
            Some(std::ffi::OsStr::new("relative-app-data")),
            "lasterm",
        )
        .expect_err("relative APPDATA must be refused");
        assert!(error.contains("APPDATA"), "error: {error}");
        assert!(error.contains("relative-app-data"), "error: {error}");
    }

    #[test]
    fn absolute_app_data_is_used() {
        let directory = instance_test_dir("absolute-app-data");
        assert_eq!(
            windows_lasterm_config_dir_for_environment(
                Some(directory.path().as_os_str()),
                "lasterm"
            )
            .expect("absolute APPDATA works"),
            directory.join("lasterm")
        );
    }

    #[test]
    fn relative_local_app_data_is_refused_with_its_variable_name() {
        let error = windows_desktop_instance_lock_path(
            Some(std::ffi::OsString::from("relative-local-app-data")),
            "lasterm",
        )
        .expect_err("relative LOCALAPPDATA must be refused");
        assert!(error.contains("LOCALAPPDATA"), "error: {error}");
        assert!(error.contains("relative-local-app-data"), "error: {error}");

        let error = windows_lasterm_state_dir_for_environment(
            Some(std::ffi::OsStr::new("relative-local-app-data")),
            "lasterm",
        )
        .expect_err("relative LOCALAPPDATA must not resolve the state directory");
        assert!(error.contains("LOCALAPPDATA"), "error: {error}");
        assert!(error.contains("relative-local-app-data"), "error: {error}");
    }

    #[test]
    fn invalid_app_data_reaches_the_hub_auth_token_caller() {
        let result =
            read_hub_auth_token_from_config_dir(windows_lasterm_config_dir_for_environment(
                Some(std::ffi::OsStr::new("relative-app-data")),
                "lasterm",
            ));

        let error = result.expect_err("relative APPDATA must not become an absent token");
        assert!(error.contains("APPDATA"), "error: {error}");
        assert!(error.contains("relative-app-data"), "error: {error}");
    }

    #[test]
    fn windows_local_app_data_creates_the_runtime_paths() {
        let local_app_data = instance_test_dir("windows-local-app-data");
        let lock_path = windows_desktop_instance_lock_path(
            Some(local_app_data.path().to_path_buf().into()),
            "lasterm",
        )
        .unwrap();
        let runtime_dir = local_app_data.join("lasterm").join("runtime");

        assert_eq!(lock_path, runtime_dir.join("desktop-instance.lock"));
        assert!(runtime_dir.is_dir());
    }

    #[test]
    fn windows_local_app_data_that_is_not_a_directory_is_refused() {
        let dir = instance_test_dir("windows-local-app-data-file");
        let path = dir.join("not-a-directory");
        std::fs::write(&path, "not a directory").unwrap();

        let error =
            windows_desktop_instance_lock_path(Some(path.clone().into()), "lasterm").unwrap_err();
        assert!(error.contains(&path.display().to_string()));
    }

    #[test]
    fn windows_unc_local_app_data_is_refused_with_its_value() {
        let unc = r"\\server\share";
        let error =
            windows_desktop_instance_lock_path(Some(std::ffi::OsString::from(unc)), "lasterm")
                .unwrap_err();
        assert!(error.contains(unc));
        assert!(error.contains("host-local"));
    }

    #[test]
    fn windows_runtime_validation_rejects_reparse_points() {
        let path = instance_test_dir("windows-reparse-point");
        let metadata = std::fs::symlink_metadata(&path).unwrap();

        let error = validate_windows_runtime_dir(&path, &metadata, true).unwrap_err();
        assert!(error.contains(&path.display().to_string()));
        assert!(error.contains("not a real directory"));
    }

    #[test]
    fn secondary_becomes_primary_when_the_holder_releases_during_retry() {
        let dir = instance_test_dir("handoff");
        let lock_path = dir.join("desktop.lock");
        let endpoint = desktop_raise_endpoint(&lock_path).unwrap();
        let holder = ProcessLock::try_acquire(&lock_path).unwrap().unwrap();
        let waiter = std::thread::spawn({
            let lock_path = lock_path.clone();
            move || acquire_desktop_instance_at(&lock_path, &endpoint)
        });

        std::thread::sleep(Duration::from_millis(150));
        drop(holder);
        assert!(matches!(
            waiter.join().unwrap().unwrap(),
            DesktopInstanceStartup::Primary(_)
        ));
    }

    /// A primary only binds its endpoint once setup has completed, so an early
    /// refusal must not prevent a later successful raise within the handoff
    /// budget.
    #[test]
    fn handoff_retries_the_endpoint_until_a_later_raise_succeeds() {
        let dir = instance_test_dir("handoff-retries-endpoint");
        let lock_path = dir.join("desktop.lock");
        let endpoint = desktop_raise_endpoint(&lock_path).unwrap();
        let _holder = ProcessLock::try_acquire(&lock_path).unwrap().unwrap();
        let attempts = Arc::new(AtomicU16::new(0));

        let result = acquire_desktop_instance_at_with_raise(&lock_path, &endpoint, {
            let attempts = attempts.clone();
            move |_| {
                if attempts.fetch_add(1, Ordering::Relaxed) == 0 {
                    RaiseRequestResult::Unanswered
                } else {
                    RaiseRequestResult::Raised
                }
            }
        });

        assert!(matches!(result.unwrap(), DesktopInstanceStartup::Secondary));
        assert_eq!(attempts.load(Ordering::Relaxed), 2);
    }

    /// Kills the mutation that removes unminimize from a raise, leaving a
    /// normally tray-less-minimized main window unable to be restored.
    #[test]
    fn raise_unminimizes_before_showing_and_focusing() {
        let window = TestWindowRaiseTarget::new(Ok(()), Ok(()), Ok(()));

        run_window_raise_actions(&window).unwrap();

        assert_eq!(window.attempts(), ["unminimize", "show", "focus"]);
    }

    /// Kills the mutation that returns after the first failing operation and
    /// skips later raise operations. It also proves only `show()` establishes
    /// a successful raise: a no-op unminimize is not enough to make a hidden
    /// window visible.
    #[test]
    fn raise_continues_after_failures_and_requires_show() {
        let partial_success = TestWindowRaiseTarget::new(
            Err("unminimize failed".to_string()),
            Ok(()),
            Err("focus failed".to_string()),
        );

        assert!(run_window_raise_actions(&partial_success).is_ok());
        assert_eq!(partial_success.attempts(), ["unminimize", "show", "focus"]);

        let show_failed =
            TestWindowRaiseTarget::new(Ok(()), Err("show failed".to_string()), Ok(()));
        let error = run_window_raise_actions(&show_failed).unwrap_err();

        assert!(error.contains("cannot show window main"));
        assert_eq!(show_failed.attempts(), ["unminimize", "show", "focus"]);
    }

    /// The handle the test window gives a dialog.
    const TEST_WINDOW_HWND: isize = 0x0bad_f00d;

    /// The main window as a quit-path dialog sees it (#874). What is done to
    /// it, and to the dialog, goes in one log, in the order it is done.
    struct TestDialogWindow {
        on_screen: Result<bool, String>,
        show_result: Result<(), String>,
        log: Arc<Mutex<Vec<String>>>,
    }

    impl TestDialogWindow {
        fn new(on_screen: Result<bool, String>, show_result: Result<(), String>) -> Self {
            Self {
                on_screen,
                show_result,
                log: Arc::default(),
            }
        }

        fn note(&self, entry: &str) {
            self.log.lock().unwrap().push(entry.to_string());
        }

        fn log(&self) -> Vec<String> {
            self.log.lock().unwrap().clone()
        }
    }

    impl WindowRaiseTarget for TestDialogWindow {
        fn label(&self) -> &str {
            "main"
        }

        fn unminimize(&self) -> Result<(), String> {
            self.note("unminimize");
            Ok(())
        }

        fn show(&self) -> Result<(), String> {
            self.note("show");
            self.show_result.clone()
        }

        fn focus(&self) -> Result<(), String> {
            self.note("focus");
            Ok(())
        }
    }

    impl HasWindowHandle for TestDialogWindow {
        fn window_handle(&self) -> Result<WindowHandle<'_>, HandleError> {
            let handle = raw_window_handle::Win32WindowHandle::new(
                std::num::NonZeroIsize::new(TEST_WINDOW_HWND).unwrap(),
            );
            Ok(unsafe { WindowHandle::borrow_raw(RawWindowHandle::Win32(handle)) })
        }
    }

    impl HasDisplayHandle for TestDialogWindow {
        fn display_handle(&self) -> Result<DisplayHandle<'_>, HandleError> {
            let handle = raw_window_handle::WindowsDisplayHandle::new();
            Ok(unsafe { DisplayHandle::borrow_raw(RawDisplayHandle::Windows(handle)) })
        }
    }

    impl DialogOwnerWindow for TestDialogWindow {
        fn on_screen(&self) -> Result<bool, String> {
            self.note("on screen?");
            self.on_screen.clone()
        }

        fn dialog_owner(&self) -> Result<DialogOwner, String> {
            self.note("handle");
            DialogOwner::of(self)
        }
    }

    /// The window handle a dialog would be given as its owner.
    fn owner_hwnd(owner: &DialogOwner) -> isize {
        match owner.window_handle().unwrap().as_raw() {
            RawWindowHandle::Win32(handle) => handle.hwnd.get(),
            other => panic!("not a Windows handle: {other:?}"),
        }
    }

    /// A dialog that writes what owns it, then that it is shown.
    struct TestDialog {
        log: Arc<Mutex<Vec<String>>>,
    }

    impl OwnableDialog for TestDialog {
        fn owned_by(self, owner: Option<&DialogOwner>) -> Self {
            let entry = match owner {
                Some(owner) => format!("owned by {:#x}", owner_hwnd(owner)),
                None => "alone".to_string(),
            };
            self.log.lock().unwrap().push(entry);
            self
        }
    }

    impl TestDialog {
        fn show(self) {
            self.log.lock().unwrap().push("dialog shown".to_string());
        }
    }

    /// #874: a question the quit waits for brings the window back from the
    /// tray, focused, and is owned by it, so it is the window Enter reaches.
    #[test]
    fn a_quit_question_shows_the_window_then_is_owned_by_it() {
        let in_tray = TestDialogWindow::new(Ok(false), Ok(()));

        let owner = place_window_for_dialog(&in_tray, DialogPlacement::OverWindow)
            .expect("the window owns the question");

        assert_eq!(owner_hwnd(&owner), TEST_WINDOW_HWND);
        assert_eq!(in_tray.log(), ["unminimize", "show", "focus", "handle"]);
    }

    /// #874: a notice is owned by a window on screen, focused first; a window
    /// in the tray is left there and the notice is shown alone, since a dialog
    /// owned by a hidden window has no taskbar button to be found by.
    #[test]
    fn a_quit_notice_is_owned_only_by_a_window_on_screen() {
        let on_screen = TestDialogWindow::new(Ok(true), Ok(()));
        let owner = place_window_for_dialog(&on_screen, DialogPlacement::OverWindowIfShown)
            .expect("a window on screen owns the notice");
        assert_eq!(owner_hwnd(&owner), TEST_WINDOW_HWND);
        assert_eq!(
            on_screen.log(),
            ["on screen?", "unminimize", "show", "focus", "handle"]
        );

        let in_tray = TestDialogWindow::new(Ok(false), Ok(()));
        assert!(place_window_for_dialog(&in_tray, DialogPlacement::OverWindowIfShown).is_none());
        assert_eq!(in_tray.log(), ["on screen?"]);

        let unknown = TestDialogWindow::new(Err("no answer".to_string()), Ok(()));
        assert!(place_window_for_dialog(&unknown, DialogPlacement::OverWindowIfShown).is_none());
        assert_eq!(unknown.log(), ["on screen?"]);
    }

    /// A window that could not be shown owns nothing: the dialog still
    /// appears, alone, rather than owned by a window nobody sees.
    #[test]
    fn a_window_that_cannot_be_shown_owns_no_quit_dialog() {
        let refused = TestDialogWindow::new(Ok(false), Err("show refused".to_string()));

        assert!(place_window_for_dialog(&refused, DialogPlacement::OverWindow).is_none());
        assert_eq!(refused.log(), ["unminimize", "show", "focus"]);
    }

    /// #874: the dialog is made, owned and shown only once the main thread
    /// has shown and focused the window, never before.
    #[test]
    fn a_quit_dialog_comes_only_after_the_main_thread_placed_the_window() {
        let window = TestDialogWindow::new(Ok(false), Ok(()));
        let log = window.log.clone();
        let (queued_tx, queued_rx) = mpsc::channel::<Box<dyn FnOnce() + Send>>();
        let (shown_tx, shown_rx) = mpsc::channel();
        let dialog_log = log.clone();
        let asking = std::thread::spawn(move || {
            let owner = place_for_dialog(
                move |action| queued_tx.send(action).map_err(|error| error.to_string()),
                move || Some(window),
                DialogPlacement::OverWindow,
            )
            .expect("the main thread answers");
            TestDialog { log: dialog_log }
                .owned_by(owner.as_ref())
                .show();
            shown_tx.send(()).unwrap();
        });

        let action = queued_rx.recv_timeout(Duration::from_secs(1)).unwrap();
        assert!(shown_rx.recv_timeout(Duration::from_millis(50)).is_err());
        assert!(log.lock().unwrap().is_empty());
        action();
        shown_rx.recv_timeout(Duration::from_secs(1)).unwrap();
        asking.join().unwrap();

        assert_eq!(
            *log.lock().unwrap(),
            [
                "unminimize",
                "show",
                "focus",
                "handle",
                "owned by 0xbadf00d",
                "dialog shown"
            ]
        );
    }

    /// A main thread that never runs the placement places nothing, and says
    /// so, rather than leave the quit waiting: the quit diagnostics then leave
    /// without a dialog (#872), and the other dialogs are shown alone.
    #[test]
    fn a_main_thread_that_never_places_the_window_is_reported() {
        let window = TestDialogWindow::new(Ok(true), Ok(()));
        let log = window.log.clone();

        let placed = place_for_dialog(
            |action| {
                drop(action);
                Ok(())
            },
            move || Some(window),
            DialogPlacement::OverWindowIfShown,
        );

        assert!(placed.is_err());
        assert!(log.lock().unwrap().is_empty());
    }

    struct TestWindowStartupTarget {
        show_result: Result<(), String>,
        focus_result: Result<(), String>,
        attempts: Mutex<Vec<&'static str>>,
    }

    impl TestWindowStartupTarget {
        fn new(show_result: Result<(), String>, focus_result: Result<(), String>) -> Self {
            Self {
                show_result,
                focus_result,
                attempts: Mutex::new(Vec::new()),
            }
        }

        fn attempts(&self) -> Vec<&'static str> {
            self.attempts.lock().unwrap().clone()
        }
    }

    impl WindowStartupTarget for TestWindowStartupTarget {
        fn show(&self) -> Result<(), String> {
            self.attempts.lock().unwrap().push("show");
            self.show_result.clone()
        }

        fn focus(&self) -> Result<(), String> {
            self.attempts.lock().unwrap().push("focus");
            self.focus_result.clone()
        }
    }

    /// A startup without a main window cannot end silently with no visible UI.
    #[test]
    fn startup_reports_a_missing_main_window_as_fatal() {
        assert_eq!(
            present_main_window_at_startup(None::<&TestWindowStartupTarget>),
            MainWindowStartupOutcome::Fatal("The main window is unavailable.".to_string())
        );
    }

    /// A native show error is fatal and retains the native diagnostic rather
    /// than leaving the application hidden without an explanation.
    #[test]
    fn startup_reports_a_native_show_error_as_fatal() {
        let window = TestWindowStartupTarget::new(
            Err("native compositor refused the window".to_string()),
            Ok(()),
        );

        assert_eq!(
            present_main_window_at_startup(Some(&window)),
            MainWindowStartupOutcome::Fatal(
                "The main window could not be shown: native compositor refused the window"
                    .to_string()
            )
        );
        assert_eq!(window.attempts(), ["show"]);
    }

    /// Focus does not make an already shown window unusable, but its failure is
    /// returned to the caller so startup logs it instead of discarding it.
    #[test]
    fn startup_reports_focus_failure_but_keeps_the_shown_window_usable() {
        let window = TestWindowStartupTarget::new(Ok(()), Err("native focus denied".to_string()));

        assert_eq!(
            present_main_window_at_startup(Some(&window)),
            MainWindowStartupOutcome::Shown {
                focus_error: Some("native focus denied".to_string())
            }
        );
        assert_eq!(window.attempts(), ["show", "focus"]);
    }

    /// Kills the P1 mutation that selects a different authority when a shell
    /// lacks XDG_RUNTIME_DIR than when a desktop launcher exports it.
    #[cfg(unix)]
    #[test]
    fn desktop_lock_authority_is_identical_with_and_without_xdg_runtime_dir() {
        let base = instance_test_dir("stable-authority");
        let uid = 42_424;
        let graphical = unix_desktop_runtime_dir_for_environment_at(
            base.path(),
            uid,
            Some(std::ffi::OsStr::new("/run/user/1000")),
        );
        let shell = unix_desktop_runtime_dir_for_environment_at(base.path(), uid, None);
        assert_eq!(graphical, shell);

        std::fs::create_dir(&graphical).unwrap();
        let first = ProcessLock::try_acquire(&graphical.join("desktop-instance.lock"))
            .unwrap()
            .unwrap();
        assert!(
            ProcessLock::try_acquire(&shell.join("desktop-instance.lock"))
                .unwrap()
                .is_none()
        );
        drop(first);
    }

    /// Kills the P2 mutation that sends success immediately after queueing UI
    /// work rather than after the main thread has performed it.
    #[cfg(unix)]
    #[test]
    fn raise_reply_is_sent_only_after_the_main_thread_action_runs() {
        let dir = instance_test_dir("raise-completion");
        let path = dir.join("desktop-raise.sock");
        let listener = UnixListener::bind(&path).unwrap();
        let (queued_tx, queued_rx) = mpsc::channel::<Box<dyn FnOnce() + Send>>();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            handle_desktop_raise_connection(
                &mut stream,
                raise_only(move || {
                    run_after_main_thread_action(
                        move |action| queued_tx.send(action).map_err(|error| error.to_string()),
                        || Ok(()),
                    )
                }),
            );
        });
        let (reply_tx, reply_rx) = mpsc::channel();
        let client = std::thread::spawn(move || {
            let mut stream = UnixStream::connect(path).unwrap();
            stream.write_all(INSTANCE_RAISE_REQUEST).unwrap();
            stream.shutdown(std::net::Shutdown::Write).unwrap();
            let mut reply = Vec::new();
            stream.read_to_end(&mut reply).unwrap();
            reply_tx.send(reply).unwrap();
        });

        let action = queued_rx.recv_timeout(Duration::from_secs(1)).unwrap();
        assert!(reply_rx.recv_timeout(Duration::from_millis(50)).is_err());
        action();
        assert_eq!(
            reply_rx.recv_timeout(Duration::from_secs(1)).unwrap(),
            INSTANCE_RAISE_SUCCESS
        );
        client.join().unwrap();
        server.join().unwrap();
    }

    /// Kills the P3 mutation that treats a primary's explicit failure response
    /// as if it were a successful raise and exits this process with status 0.
    #[cfg(unix)]
    #[test]
    fn failure_reply_from_the_primary_is_reported() {
        let dir = instance_test_dir("raise-failure");
        let lock_path = dir.join("desktop.lock");
        let endpoint = desktop_raise_endpoint(&lock_path).unwrap();
        let listener = UnixListener::bind(&endpoint.path).unwrap();
        let holder = ProcessLock::try_acquire(&lock_path).unwrap().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            handle_desktop_raise_connection(
                &mut stream,
                raise_only(|| Err("window unavailable".to_string())),
            );
        });

        let error = match acquire_desktop_instance_at(&lock_path, &endpoint) {
            Err(error) => error,
            Ok(_) => panic!("a failure reply must not be treated as a successful secondary"),
        };
        assert!(error.contains("could not show its window"));
        drop(holder);
        server.join().unwrap();
    }

    /// Kills the P3 mutation that exits after an unanswered connection instead
    /// of retrying the lock, which is the handoff race after a dead primary.
    #[cfg(unix)]
    #[test]
    fn no_reply_retries_the_lock_and_becomes_primary() {
        let dir = instance_test_dir("raise-no-reply");
        let lock_path = dir.join("desktop.lock");
        let endpoint = desktop_raise_endpoint(&lock_path).unwrap();
        let listener = UnixListener::bind(&endpoint.path).unwrap();
        let holder = ProcessLock::try_acquire(&lock_path).unwrap().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = Vec::new();
            stream.read_to_end(&mut request).unwrap();
            std::thread::sleep(INSTANCE_RAISE_TIMEOUT + Duration::from_millis(50));
        });
        let waiter = std::thread::spawn({
            let lock_path = lock_path.clone();
            let endpoint = endpoint.clone();
            move || acquire_desktop_instance_at(&lock_path, &endpoint)
        });

        std::thread::sleep(Duration::from_millis(100));
        drop(holder);
        assert!(matches!(
            waiter.join().unwrap().unwrap(),
            DesktopInstanceStartup::Primary(_)
        ));
        server.join().unwrap();
    }

    /// Kills the P5 mutation that leaves a stale Unix socket preventing the
    /// next lock holder from binding its listener.
    #[cfg(unix)]
    #[test]
    fn stale_desktop_raise_socket_is_replaced_by_the_next_primary() {
        let dir = instance_test_dir("stale-raise-socket");
        let path = dir.join("desktop-raise.sock");
        drop(UnixListener::bind(&path).unwrap());
        assert!(path.exists());
        let listener = bind_desktop_raise_socket(&path).unwrap();
        assert!(path.exists());
        drop(listener);
    }

    /// Kills the P5 mutation that releases the lock while leaving the socket
    /// name behind after a normal primary shutdown.
    #[cfg(unix)]
    #[test]
    fn desktop_raise_listener_cleanup_removes_its_socket_before_lock_release() {
        let dir = instance_test_dir("raise-listener-cleanup");
        let path = dir.join("desktop-raise.sock");
        drop(UnixListener::bind(&path).unwrap());
        let listener = DesktopRaiseListener {
            stop: Arc::new(AtomicBool::new(false)),
            path: path.clone(),
        };
        drop(listener);
        assert!(!path.exists());
    }

    /// The handler's action for a raise test: `raise` for `raise-v1`, and a
    /// refusal for anything else.
    #[cfg(unix)]
    fn raise_only(
        raise: impl FnOnce() -> Result<(), String>,
    ) -> impl FnOnce(open_folder::InstanceRequest) -> bool {
        move |request| matches!(request, open_folder::InstanceRequest::Raise) && raise().is_ok()
    }

    /// A stream that fails the test on any read past `budget` bytes, and keeps
    /// what is written to it.
    struct BudgetedStream {
        input: Vec<u8>,
        position: usize,
        budget: usize,
        written: Vec<u8>,
    }

    impl Read for BudgetedStream {
        fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
            if buffer.is_empty() || self.position == self.input.len() {
                return Ok(0);
            }
            assert!(
                self.position < self.budget,
                "read past the budget of {} bytes",
                self.budget
            );
            buffer[0] = self.input[self.position];
            self.position += 1;
            Ok(1)
        }
    }

    impl Write for BudgetedStream {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.written.extend_from_slice(bytes);
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    /// Kills the P4 mutation that accepts an arbitrary local socket payload as
    /// a raise request. Invalid bytes receive no response and never invoke UI;
    /// the listener reads no byte past its budget (#1236).
    #[test]
    fn unknown_or_oversized_raise_request_is_rejected_without_action() {
        let mut over_long = open_folder::OPEN_REQUEST_PREFIX.to_vec();
        over_long.resize(open_folder::INSTANCE_REQUEST_MAX_BYTES + 32, b'a');
        let mut complete_over_long = open_folder::OPEN_REQUEST_PREFIX.to_vec();
        complete_over_long.resize(open_folder::INSTANCE_OPEN_MAX_BYTES, b'a');
        complete_over_long.push(b'\n');
        for request in [
            b"unknown\n".to_vec(),
            b"open-v1C:\\x\n".to_vec(),
            over_long,
            complete_over_long,
        ] {
            let mut stream = BudgetedStream {
                input: request.clone(),
                position: 0,
                budget: open_folder::INSTANCE_REQUEST_MAX_BYTES,
                written: Vec::new(),
            };
            let invoked = Arc::new(AtomicBool::new(false));
            let action_invoked = invoked.clone();
            handle_desktop_raise_connection(&mut stream, move |_| {
                action_invoked.store(true, Ordering::Relaxed);
                true
            });
            assert!(!invoked.load(Ordering::Relaxed));
            assert!(stream.written.is_empty(), "no reply");
            assert!(stream.position <= open_folder::INSTANCE_REQUEST_MAX_BYTES);
        }
        // A reply read stops at its own, smaller cap.
        let mut long_reply = BudgetedStream {
            input: vec![b'x'; 200],
            position: 0,
            budget: INSTANCE_RAISE_MAX_BYTES,
            written: Vec::new(),
        };
        assert_eq!(
            read_delimited_raise_message(&mut long_reply, INSTANCE_RAISE_MAX_BYTES).unwrap(),
            None
        );
        assert_eq!(long_reply.position, INSTANCE_RAISE_MAX_BYTES);
    }

    /// `open-v1` reaches the action with its folder; a body that is not UTF-8
    /// is refused with `error`; `raise-v1` is unchanged (#1236).
    #[test]
    fn open_requests_reach_the_action_and_are_answered() {
        let respond = |request: &[u8], answer: bool| {
            let mut stream = std::io::Cursor::new(request.to_vec());
            let seen = Arc::new(Mutex::new(None));
            let record = seen.clone();
            handle_desktop_raise_connection(&mut stream, move |request| {
                *record.lock().unwrap() = Some(request);
                answer
            });
            let reply = stream.into_inner()[request.len()..].to_vec();
            let seen = seen.lock().unwrap().take();
            (seen, reply)
        };
        let folder = format!("C:\\{}", "é".repeat(60));
        let mut frame = open_folder::OPEN_REQUEST_PREFIX.to_vec();
        frame.extend_from_slice(folder.as_bytes());
        frame.push(b'\n');
        assert!(frame.len() > INSTANCE_RAISE_MAX_BYTES);
        assert_eq!(
            respond(&frame, true),
            (
                Some(open_folder::InstanceRequest::Open(Some(folder.into()))),
                INSTANCE_RAISE_SUCCESS.to_vec()
            )
        );
        assert_eq!(
            respond(b"open-v1 \xff\n", false),
            (
                Some(open_folder::InstanceRequest::Open(None)),
                INSTANCE_RAISE_FAILURE.to_vec()
            )
        );
        assert_eq!(
            respond(INSTANCE_RAISE_REQUEST, true),
            (
                Some(open_folder::InstanceRequest::Raise),
                INSTANCE_RAISE_SUCCESS.to_vec()
            )
        );

        // C3's bound, 783 bytes (8 + 3 x 258 + 1, more than the longest folder
        // the rule accepts needs), written out: a request of that size is read
        // whole; one byte more is not.
        let longest = format!("C:\\{}", "漢".repeat(257));
        let mut frame = b"open-v1 ".to_vec();
        frame.extend_from_slice(longest.as_bytes());
        frame.push(b'\n');
        assert_eq!(frame.len(), 783);
        assert_eq!(
            respond(&frame, true),
            (
                Some(open_folder::InstanceRequest::Open(Some(
                    longest.clone().into()
                ))),
                INSTANCE_RAISE_SUCCESS.to_vec()
            )
        );
        let mut over = b"open-v1 ".to_vec();
        over.extend_from_slice(format!("{longest}x").as_bytes());
        over.push(b'\n');
        assert_eq!(over.len(), 784);
        assert_eq!(respond(&over, true), (None, Vec::new()));

        let path = format!("C:\\{}", "漢".repeat(255));
        assert_eq!(path.encode_utf16().count(), 258);
        assert!(lasterm_explorer_command::rule::lexically_acceptable(&path));
        let profile_id = "01ARZ3NDEKTSV4RRFFQ69G5FPA";
        let named = format!("open-profile-v1 {profile_id} {path}\n");
        assert!(named.len() > open_folder::INSTANCE_OPEN_MAX_BYTES);
        assert_eq!(
            respond(named.as_bytes(), true),
            (
                Some(open_folder::InstanceRequest::Open(Some(
                    open_folder::FolderRequest::Profile {
                        path: path.clone(),
                        profile_id: profile_id.to_string(),
                    }
                ))),
                INSTANCE_RAISE_SUCCESS.to_vec(),
            )
        );
        assert_eq!(
            respond(format!("open-v1 {path}\n").as_bytes(), true),
            (
                Some(open_folder::InstanceRequest::Open(Some(path.into()))),
                INSTANCE_RAISE_SUCCESS.to_vec(),
            )
        );
    }

    #[test]
    fn fragmented_raise_message_is_read_to_its_delimiter() {
        let mut reader = FragmentedReader::new([b"raise-".to_vec(), b"v1\n".to_vec()]);

        assert_eq!(
            read_delimited_raise_message(&mut reader, INSTANCE_RAISE_MAX_BYTES).unwrap(),
            Some(INSTANCE_RAISE_REQUEST.to_vec())
        );
    }

    #[test]
    fn unterminated_raise_message_at_the_byte_cap_is_refused() {
        let mut reader = FragmentedReader::new([vec![b'x'; INSTANCE_RAISE_MAX_BYTES]]);

        assert_eq!(
            read_delimited_raise_message(&mut reader, INSTANCE_RAISE_MAX_BYTES).unwrap(),
            None
        );
    }

    /// A quit decided closes the admission of folders, also once its attempt
    /// has ended in leaving; an abandoned quit leaves it open (#1236).
    #[test]
    fn a_decided_quit_closes_the_admission_of_folders() {
        let mut coordinator = QuitCoordinator::default();
        assert!(coordinator.admits_folders());
        let QuitStart::Started(id) = coordinator.begin() else {
            panic!("a quit starts");
        };
        assert!(!coordinator.admits_folders(), "while the quit runs");
        assert!(matches!(
            coordinator.request_finished(id, false, QuitRequestResult::Conflict(Some(1))),
            QuitAction::AskNative { .. }
        ));
        let _ = coordinator.resolve_native_consent(false);
        assert!(coordinator.admits_folders(), "the quit was abandoned");

        let QuitStart::Started(id) = coordinator.begin() else {
            panic!("a second quit starts");
        };
        let _ = coordinator.request_finished(
            id,
            false,
            QuitRequestResult::Unobserved(HubQuitTarget {
                pid: 1,
                instance_id: "hub".to_string(),
            }),
        );
        let _ = coordinator.observation_finished(id, Err("not confirmed".to_string()), None);
        assert!(
            !coordinator.admits_folders(),
            "an exit decided, its dialog still open"
        );

        // What the admission reads besides the coordinator.
        let idle = QuitCoordinator::default();
        assert!(folder_admission(false, false, &idle));
        assert!(
            !folder_admission(true, false, &idle),
            "leaving decided: a restart, a quit after the hub died, a quit carried out"
        );
        assert!(
            !folder_admission(false, true, &idle),
            "a quit or restart the uploads defer"
        );
        let mut running = QuitCoordinator::default();
        let _ = running.begin();
        assert!(!folder_admission(false, false, &running));
    }

    /// The raise for a folder counts only a window left on screen (#1236).
    #[test]
    fn a_raise_for_a_folder_must_leave_the_window_on_screen() {
        let window = TestWindowRaiseTarget::new(Ok(()), Ok(()), Ok(()));
        assert_eq!(raise_window_on_screen(&window, || Ok(true)), Ok(()));
        assert_eq!(window.attempts(), ["unminimize", "show", "focus"]);

        let shown_but_minimized = TestWindowRaiseTarget::new(Ok(()), Ok(()), Ok(()));
        assert!(raise_window_on_screen(&shown_but_minimized, || Ok(false)).is_err());

        let unreadable = TestWindowRaiseTarget::new(Ok(()), Ok(()), Ok(()));
        assert!(raise_window_on_screen(&unreadable, || Err("no state".to_string())).is_err());

        let not_shown = TestWindowRaiseTarget::new(Ok(()), Err("hidden".to_string()), Ok(()));
        assert!(raise_window_on_screen(&not_shown, || panic!("not asked")).is_err());
    }

    /// A start with a folder, the lock held by a running instance: `open-v1`
    /// with the folder reaches that instance's endpoint, through a real pipe,
    /// and its answer decides (#1236).
    #[cfg(windows)]
    #[test]
    fn a_second_start_with_a_folder_sends_it_to_the_running_instance() {
        for (answer, expected) in [
            (true, None),
            (
                false,
                Some("The running Lasterm instance could not open the folder."),
            ),
        ] {
            let dir = instance_test_dir("open-folder-handoff");
            let lock_path = dir.join("desktop.lock");
            let endpoint = desktop_raise_endpoint(&lock_path).unwrap();
            let _holder = ProcessLock::try_acquire(&lock_path).unwrap().unwrap();
            let seen = Arc::new(Mutex::new(Vec::new()));
            let _listener = serve_desktop_endpoint(&endpoint, {
                let seen = seen.clone();
                move |request| {
                    seen.lock().unwrap().push(request);
                    answer
                }
            });
            let folder = dir.display().to_string();

            let result =
                acquire_desktop_instance_with(&lock_path, &endpoint, Some(&folder.clone().into()));

            match expected {
                None => assert!(matches!(result, Ok(DesktopInstanceStartup::Secondary))),
                Some(message) => assert_eq!(result.err().as_deref(), Some(message)),
            }
            assert_eq!(
                *seen.lock().unwrap(),
                [open_folder::InstanceRequest::Open(Some(folder.into()))]
            );
            if answer {
                let path = format!("C:\\{}", "漢".repeat(255));
                assert_eq!(path.encode_utf16().count(), 258);
                assert!(lasterm_explorer_command::rule::lexically_acceptable(&path));
                let legacy = open_folder::FolderRequest::Default(path.clone());
                let named = open_folder::FolderRequest::Profile {
                    path,
                    profile_id: "01ARZ3NDEKTSV4RRFFQ69G5FPA".to_string(),
                };
                for request in [legacy, named] {
                    assert!(matches!(
                        acquire_desktop_instance_with(&lock_path, &endpoint, Some(&request)),
                        Ok(DesktopInstanceStartup::Secondary)
                    ));
                    assert_eq!(
                        seen.lock().unwrap().last(),
                        Some(&open_folder::InstanceRequest::Open(Some(request)))
                    );
                }
            }
        }

        // Without a folder: `raise-v1`, as before.
        let dir = instance_test_dir("open-folder-handoff-raise");
        let lock_path = dir.join("desktop.lock");
        let endpoint = desktop_raise_endpoint(&lock_path).unwrap();
        let _holder = ProcessLock::try_acquire(&lock_path).unwrap().unwrap();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let _listener = serve_desktop_endpoint(&endpoint, {
            let seen = seen.clone();
            move |request| {
                seen.lock().unwrap().push(request);
                true
            }
        });
        assert!(matches!(
            acquire_desktop_instance_with(&lock_path, &endpoint, None),
            Ok(DesktopInstanceStartup::Secondary)
        ));
        assert_eq!(*seen.lock().unwrap(), [open_folder::InstanceRequest::Raise]);
    }

    /// The complete first-use anchor written by the hub: the child-owned stdout
    /// carries both its OS-assigned port and the public key to pin.
    #[test]
    fn listening_port_comes_from_the_hub_announcement() {
        assert_eq!(
            parse_listening_port(
                "lasterm hub listening on https://127.0.0.1:45999 (spki: AQID) (build: 5c31e75)"
            ),
            Some(45999)
        );
        assert_eq!(
            parse_listening_announcement(
                "lasterm hub listening on https://127.0.0.1:45999 (spki: AQID) (build: 5c31e75)"
            ),
            Some(HubAnnouncement {
                port: 45999,
                spki: vec![1, 2, 3]
            })
        );
    }

    #[test]
    fn a_line_that_does_not_announce_a_port_yields_none() {
        // Startup treats `None` as "not ready yet", so anything this accepts by
        // mistake becomes the port the client talks to.
        for line in [
            "",
            "lasterm hub listening on http://127.0.0.1:",
            "lasterm hub listening on http://127.0.0.1:0",
            "lasterm hub listening on http://127.0.0.1:99999", // beyond u16
            "lasterm hub listening on http://10.0.0.5:4100",   // not loopback
            "Config dir : /home/someone/.config/lasterm",
            "listening on http://127.0.0.1", // no colon, no port
            // Prose that contains the announcement rather than being it. A substring
            // match read 4444 out of each of these.
            "warning: not listening on http://127.0.0.1:4444 because unavailable",
            "retrying: lasterm hub listening on http://127.0.0.1:4444 failed",
            "lasterm hub listening on http://127.0.0.1:4444garbage",
            "lasterm hub listening on http://127.0.0.1:4444/api",
            // A leading space defeated the start anchor while a trailing word passed
            // the end one, so the whole line parsed as an announcement.
            " lasterm hub listening on http://127.0.0.1:4444 failed",
            "lasterm hub listening on http://127.0.0.1:4444 failed",
            "lasterm hub listening on http://127.0.0.1:4444 (retrying)",
            // Malformed tails that begin with the allowed prefix.
            "lasterm hub listening on http://127.0.0.1:4444 (build:",
            "lasterm hub listening on http://127.0.0.1:4444 (build: failed) not serving",
            "lasterm hub listening on http://127.0.0.1:4444 (build: a b)",
            // These were valid before the SPKI travelled on the trusted pipe.
            "lasterm hub listening on https://127.0.0.1:4100",
            "lasterm hub listening on https://127.0.0.1:4100 (build: old)",
            "lasterm hub listening on https://127.0.0.1:4100 (spki: ) (build: new)",
            "lasterm hub listening on https://127.0.0.1:4100 (spki: not-base64) (build: new)",
            "lasterm hub listening on https://127.0.0.1:4100 (spki: AQID) (build: new) trailing",
        ] {
            assert_eq!(parse_listening_port(line), None, "line: {line:?}");
        }
    }

    /// An exit is final: a stdout line arriving after termination must not put the
    /// child back into service. The launch path reads one cell and acts on it, so a
    /// resurrected `Serving` would send the client at a port whose process is gone.
    #[test]
    fn an_exit_is_never_overwritten_by_a_late_announcement() {
        // Serialised by the shared static this test drives; the launch path does not
        // run under `cargo test`, so nothing else writes it.
        let first = HubAnnouncement {
            port: 4137,
            spki: vec![1],
        };
        publish_hub_state(HubState::Serving(first.clone()));
        assert_eq!(hub_state(), HubState::Serving(first));

        publish_hub_state(HubState::Exited(Some(73)));
        assert_eq!(hub_state(), HubState::Exited(Some(73)));

        publish_hub_state(HubState::Serving(HubAnnouncement {
            port: 4200,
            spki: vec![2],
        }));
        assert_eq!(
            hub_state(),
            HubState::Exited(Some(73)),
            "a late announcement resurrected a child that had already gone"
        );

        // A later exit still replaces an earlier one: the last word on how it went.
        publish_hub_state(HubState::Exited(None));
        assert_eq!(hub_state(), HubState::Exited(None));

        // A restart is the one way out of an exit (#143), and one launch at a time.
        assert!(begin_hub_restart());
        assert_eq!(hub_state(), HubState::Starting);
        assert!(
            !begin_hub_restart(),
            "a second restart joined a launch in progress"
        );
        // A launch that failed before its child reported anything ends as an exit.
        end_failed_hub_restart();
        assert_eq!(hub_state(), HubState::Exited(None));

        assert!(begin_hub_restart());
        let restarted = HubAnnouncement {
            port: 4300,
            spki: vec![3],
        };
        publish_hub_state(HubState::Serving(restarted.clone()));
        assert!(!begin_hub_restart(), "a serving hub was restarted");
        end_failed_hub_restart();
        assert_eq!(
            hub_state(),
            HubState::Serving(restarted),
            "ending a failed restart touched a hub that serves"
        );
        publish_hub_state(HubState::Exited(None));
    }

    static CLOSE_BEHAVIOR_TEST_COUNTER: AtomicU16 = AtomicU16::new(0);

    struct CloseBehaviorTestFixture(PathBuf);

    impl CloseBehaviorTestFixture {
        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for CloseBehaviorTestFixture {
        fn drop(&mut self) {
            let Some(parent) = self.0.parent() else {
                return;
            };
            if let Err(error) = std::fs::remove_dir_all(parent) {
                if error.kind() != std::io::ErrorKind::NotFound {
                    eprintln!(
                        "[lasterm] could not remove test directory {}: {error}",
                        parent.display()
                    );
                }
            }
        }
    }

    fn close_behavior_test_path(name: &str) -> CloseBehaviorTestFixture {
        let unique = format!(
            "lasterm-close-behavior-{name}-{}-{}",
            std::process::id(),
            CLOSE_BEHAVIOR_TEST_COUNTER.fetch_add(1, Ordering::Relaxed)
        );
        CloseBehaviorTestFixture(
            std::env::temp_dir()
                .join(unique)
                .join("close-behavior.json"),
        )
    }

    #[test]
    fn display_language_ipc_rejects_a_first_delivery_from_the_previous_document() {
        use serde_json::{json, Value};

        let fixture = close_behavior_test_path("display-language");
        let path = fixture.path().with_file_name("display-language.json");
        let app = tauri::test::mock_builder()
            .manage(display_language::DisplayLanguage::load(Some(path.clone())))
            .invoke_handler(tauri::generate_handler![
                display_language::get_display_language,
                display_language::reconcile_display_language,
                display_language::save_display_language,
            ])
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("build the mock app");
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .expect("open the mock webview");
        let invoke = |command: &str, body: Value| {
            let url = if cfg!(windows) {
                "http://tauri.localhost"
            } else {
                "tauri://localhost"
            };
            tauri::test::get_ipc_response(
                &window,
                tauri::webview::InvokeRequest {
                    cmd: command.into(),
                    callback: tauri::ipc::CallbackFn(0),
                    error: tauri::ipc::CallbackFn(1),
                    url: url.parse().unwrap(),
                    body: tauri::ipc::InvokeBody::Json(body),
                    headers: tauri::http::HeaderMap::new(),
                    invoke_key: tauri::test::INVOKE_KEY.to_string(),
                },
            )
            .expect("display language IPC replies")
            .deserialize::<Value>()
            .unwrap()
        };
        let language = app.state::<display_language::DisplayLanguage>();
        language.document_started();
        let earlier = invoke("get_display_language", json!({}));
        let from_old_document = json!({"selection": {
            "document": earlier["document"], "revision": earlier["revision"], "preference": "de"
        }});
        language.document_started();
        let current = invoke("get_display_language", json!({}));

        let ignored = invoke("save_display_language", from_old_document.clone());
        assert_eq!(ignored["status"], "superseded");
        assert_eq!(ignored["state"], current);
        assert!(!path.exists());

        let pending = json!({"selection": {
            "document": current["document"], "revision": current["revision"], "preference": "de"
        }});
        let retired = invoke("reconcile_display_language", pending.clone());
        assert_eq!(retired["status"], "refused");
        assert_eq!(retired["state"]["preference"], current["preference"]);
        assert_eq!(retired["state"]["revision"], 1);
        assert_eq!(invoke("save_display_language", pending), retired);
        assert!(!path.exists());

        let selection = json!({"selection": {
            "document": current["document"], "revision": retired["state"]["revision"], "preference": "fr"
        }});
        let saved = invoke("save_display_language", selection.clone());
        assert_eq!(saved["status"], "saved");
        assert_eq!(saved["state"]["locale"], "fr");
        assert_eq!(invoke("reconcile_display_language", selection), saved);
        let late_again = invoke("save_display_language", from_old_document);
        assert_eq!(late_again["status"], "superseded");
        assert_eq!(late_again["state"], saved["state"]);
        assert_eq!(
            std::fs::read_to_string(path).unwrap(),
            r#"{"language":"fr"}"#
        );
    }

    #[test]
    fn stored_tray_behavior_reads_as_hide() {
        let fixture = close_behavior_test_path("tray");
        let path = fixture.path();
        std::fs::create_dir_all(path.parent().expect("test path parent")).expect("create test dir");
        std::fs::write(path, r#"{"closeBehavior":"tray"}"#).expect("write test config");

        assert_eq!(
            read_close_behavior_from_path(path),
            CloseBehaviorConfigState::Stored(CloseBehavior::Hide)
        );
    }

    #[test]
    fn unknown_or_unreadable_close_behavior_is_not_a_decision() {
        let fixture = close_behavior_test_path("invalid");
        let path = fixture.path();
        std::fs::create_dir_all(path.parent().expect("test path parent")).expect("create test dir");
        std::fs::write(path, r#"{"closeBehavior":"destroy"}"#).expect("write test config");

        assert_eq!(
            read_close_behavior_from_path(path),
            CloseBehaviorConfigState::Unreadable
        );
        assert_eq!(
            close_behavior_command_result(read_close_behavior_from_path(path)),
            Err("failed to read close preference".to_string())
        );

        std::fs::remove_file(path).expect("remove test config");
        assert_eq!(
            read_close_behavior_from_path(path),
            CloseBehaviorConfigState::Missing
        );
        assert_eq!(
            close_behavior_command_result(read_close_behavior_from_path(path)),
            Ok(CloseBehavior::Ask)
        );
    }

    #[test]
    fn written_close_behavior_is_readable_without_a_window() {
        let fixture = close_behavior_test_path("round-trip");
        let path = fixture.path();

        write_close_behavior_to_path(path, CloseBehavior::Quit).expect("write close preference");

        assert_eq!(
            read_close_behavior_from_path(path),
            CloseBehaviorConfigState::Stored(CloseBehavior::Quit)
        );
    }

    #[test]
    fn interrupted_close_behavior_replace_keeps_the_previous_preference() {
        let fixture = close_behavior_test_path("interrupted-replace");
        let path = fixture.path();
        write_close_behavior_to_path(path, CloseBehavior::Ask).expect("write initial preference");

        let error = write_close_behavior_to_path_with_replace(path, CloseBehavior::Quit, |_, _| {
            Err(std::io::Error::new(
                std::io::ErrorKind::Interrupted,
                "simulated interrupted replace",
            ))
        })
        .expect_err("interrupted replace must fail");

        assert!(error.contains("failed to replace close preference"));
        assert_eq!(
            read_close_behavior_from_path(path),
            CloseBehaviorConfigState::Stored(CloseBehavior::Ask)
        );
    }

    fn test_target() -> HubQuitTarget {
        HubQuitTarget {
            pid: 42,
            instance_id: "target".to_string(),
        }
    }

    #[test]
    fn declined_native_conflict_keeps_the_hub_and_app_open() {
        let mut coordinator = QuitCoordinator::default();
        let QuitStart::Started(id) = coordinator.begin() else {
            panic!("first gesture must start an attempt");
        };
        assert!(matches!(
            coordinator.request_finished(id, false, QuitRequestResult::Conflict(Some(2))),
            QuitAction::AskNative { others: Some(2) }
        ));

        assert!(matches!(
            coordinator.resolve_native_consent(false),
            QuitAction::Ignore
        ));
        assert!(matches!(
            coordinator.request_finished(
                id,
                false,
                QuitRequestResult::Committed {
                    target: test_target(),
                    diagnostic: None
                }
            ),
            QuitAction::Ignore
        ));
        assert!(coordinator.active.is_none());
    }

    #[test]
    fn a_second_gesture_joins_the_active_attempt() {
        let mut coordinator = QuitCoordinator::default();
        let QuitStart::Started(_) = coordinator.begin() else {
            panic!("first gesture must start an attempt");
        };
        assert!(matches!(coordinator.begin(), QuitStart::InProgress));
        assert_eq!(coordinator.next_id, 1);
    }

    #[test]
    fn native_conflict_confirmation_sends_the_override() {
        let mut coordinator = QuitCoordinator::default();
        let QuitStart::Started(id) = coordinator.begin() else {
            panic!("first gesture must start an attempt");
        };
        assert!(matches!(
            coordinator.resolve_native_consent(true),
            QuitAction::Ignore
        ));
        assert!(matches!(
            coordinator.request_finished(id, false, QuitRequestResult::Conflict(Some(3))),
            QuitAction::AskNative { others: Some(3) }
        ));
        assert!(matches!(
            coordinator.resolve_native_consent(true),
            QuitAction::SendForced { attempt_id } if attempt_id == id
        ));
    }

    #[test]
    fn lost_quit_response_is_observed_instead_of_reported_as_a_failure() {
        let mut coordinator = QuitCoordinator::default();
        let QuitStart::Started(id) = coordinator.begin() else {
            panic!("first gesture must start an attempt");
        };

        assert!(matches!(
            coordinator.request_finished(id, false, QuitRequestResult::Unobserved(test_target())),
            QuitAction::Observe { attempt_id, .. } if attempt_id == id
        ));
    }

    /// #872: the hub took the quit, then its teardown timed out and it exited
    /// 1. However that is learned, the app leaves.
    #[test]
    fn a_hub_that_exits_during_its_quit_ends_the_quit_whatever_comes_late() {
        let mut coordinator = QuitCoordinator::default();
        assert!(matches!(coordinator.hub_exited(), QuitAction::Ignore));

        // Before its answer was read: the answer, when it comes, belongs to no attempt.
        let QuitStart::Started(id) = coordinator.begin() else {
            panic!("starts")
        };
        assert!(matches!(coordinator.hub_exited(), QuitAction::Exit));
        assert!(!coordinator.in_progress());
        assert!(matches!(
            coordinator.request_finished(
                id,
                false,
                QuitRequestResult::Committed {
                    target: test_target(),
                    diagnostic: None
                }
            ),
            QuitAction::Ignore
        ));

        // While its teardown is being confirmed: nor does the observation.
        let QuitStart::Started(id) = coordinator.begin() else {
            panic!("starts again")
        };
        let _ =
            coordinator.request_finished(id, false, QuitRequestResult::Unobserved(test_target()));
        assert!(matches!(coordinator.hub_exited(), QuitAction::Exit));
        assert!(matches!(
            coordinator.observation_finished(id, Err("runtime record remains".to_string()), None),
            QuitAction::Ignore
        ));

        // What the hub said of the agent is still said.
        let QuitStart::Started(id) = coordinator.begin() else {
            panic!("starts a third time")
        };
        let _ = coordinator.request_finished(
            id,
            false,
            classify_quit_response(503, r#"{"message":"record mismatch"}"#, test_target()),
        );
        assert!(matches!(
            coordinator.hub_exited(),
            QuitAction::ExitWithDiagnostic(message) if message == "record mismatch"
        ));
    }

    /// #872: a teardown that could not be confirmed left the app open over a
    /// hub that was going, with nothing to do but kill it.
    #[test]
    fn an_unconfirmed_teardown_says_why_then_leaves() {
        let mut coordinator = QuitCoordinator::default();
        let QuitStart::Started(id) = coordinator.begin() else {
            panic!("starts")
        };
        let _ = coordinator.request_finished(
            id,
            false,
            QuitRequestResult::Committed {
                target: test_target(),
                diagnostic: None,
            },
        );
        assert!(matches!(
            coordinator.observation_finished(
                id,
                Err("Hub teardown was not confirmed within 47000ms: runtime record remains".to_string()),
                None
            ),
            QuitAction::ExitUnconfirmed(message) if message.contains("not confirmed")
        ));
        assert!(!coordinator.in_progress());
    }

    /// #872: the quit was decided, but the event loop that carries out
    /// `app.exit` ran on a main thread that no longer ran.
    #[test]
    fn a_decided_quit_ends_the_process_when_the_event_loop_never_does() {
        let (ended, ended_received) = mpsc::channel();
        let asked = Arc::new(AtomicUsize::new(0));
        let asked_for_exit = asked.clone();
        leave(
            move || {
                asked_for_exit.fetch_add(1, Ordering::SeqCst);
            },
            move || {
                let _ = ended.send(());
            },
            Duration::from_millis(20),
        );
        assert_eq!(asked.load(Ordering::SeqCst), 1);
        ended_received
            .recv_timeout(Duration::from_secs(5))
            .expect("the process is ended though the event loop never exits");
    }

    #[test]
    fn missing_runtime_record_fails_instead_of_exiting_the_app() {
        assert!(matches!(
            missing_runtime_record_quit_result(),
            QuitRequestResult::Failed(message) if message.contains("runtime record is missing")
        ));
    }

    #[test]
    fn desktop_quit_uses_the_hub_quit_endpoint_that_ends_the_agent() {
        assert_eq!(hub_quit_url(4100, false), "https://127.0.0.1:4100/api/quit");
        assert_eq!(
            hub_quit_url(4100, true),
            "https://127.0.0.1:4100/api/quit?force=1"
        );
    }

    #[test]
    fn unreadable_runtime_never_proves_the_hub_stopped() {
        let error = observe_hub_quit_with(
            &test_target(),
            || RuntimeLoadResult::Unreadable("corrupt JSON".to_string()),
            |_| false,
            Duration::ZERO,
        )
        .expect_err("unreadable runtime must fail observation");
        assert!(error.contains("cannot be read"));
    }

    // Unix only: the helper it exercises is the POSIX errno rule. Windows
    // expresses the same fail-closed rule over parsed `tasklist` output.
    #[cfg(not(target_os = "windows"))]
    #[test]
    fn inconclusive_pid_probe_never_proves_the_hub_stopped() {
        assert!(pid_probe_reports_alive(Err(None)));
        let error = observe_hub_quit_with(
            &test_target(),
            || RuntimeLoadResult::Absent,
            |_| true,
            Duration::ZERO,
        )
        .expect_err("a probe error is live, not proof of teardown");
        assert!(error.contains("PID remains live"));
    }

    #[test]
    fn connection_refusal_is_reported_as_a_transport_failure_not_observation() {
        let error = reqwest::blocking::Client::builder()
            .build()
            .expect("client")
            .post("http://127.0.0.1:0/api/quit")
            .send()
            .expect_err("port zero refuses connections");
        assert!(matches!(
            classify_quit_transport_error(error, test_target()),
            QuitRequestResult::Failed(message) if message.contains("was not sent")
        ));
    }

    #[test]
    fn observation_window_covers_request_stopper_and_graceful_shutdown_bounds() {
        assert_eq!(
            HUB_QUIT_OBSERVE_TIMEOUT,
            Duration::from_millis(HUB_QUIT_REQUEST_TIMEOUT_MS)
                + Duration::from_millis(HUB_AGENT_STOP_TIMEOUT_MS)
                + Duration::from_millis(HUB_GRACEFUL_SHUTDOWN_TIMEOUT_MS)
        );
    }

    #[test]
    fn replacement_hub_is_not_the_target_having_stopped() {
        let error = observe_hub_quit_with(
            &test_target(),
            || {
                RuntimeLoadResult::Present(RuntimeInfo {
                    pid: Some(99),
                    port: 4101,
                    instance_id: Some("replacement".to_string()),
                    owner_token: None,
                    spki: None,
                })
            },
            |_| false,
            Duration::ZERO,
        )
        .expect_err("replacement must fail observation");
        assert!(error.contains("replacement hub"));
    }

    #[test]
    fn a_503_observes_teardown_then_reports_the_hub_diagnostic() {
        let mut coordinator = QuitCoordinator::default();
        let QuitStart::Started(id) = coordinator.begin() else {
            panic!("starts")
        };
        let result = classify_quit_response(
            503,
            r#"{"message":"agent socket did not answer"}"#,
            test_target(),
        );
        let action = coordinator.request_finished(id, false, result);
        let QuitAction::Observe { diagnostic, .. } = action else {
            panic!("must observe")
        };
        assert_eq!(diagnostic.as_deref(), Some("agent socket did not answer"));
        assert!(matches!(
            coordinator.observation_finished(id, Ok(()), diagnostic),
            QuitAction::ExitWithDiagnostic(message) if message == "agent socket did not answer"
        ));
    }

    #[test]
    fn forced_refusal_fails_instead_of_asking_a_second_time() {
        let mut coordinator = QuitCoordinator::default();
        let QuitStart::Started(id) = coordinator.begin() else {
            panic!("starts")
        };
        let _ = coordinator.request_finished(id, false, QuitRequestResult::Conflict(None));
        let _ = coordinator.resolve_native_consent(true);
        assert!(matches!(
            coordinator.request_finished(id, true, QuitRequestResult::Conflict(None)),
            QuitAction::Failed(message) if message.contains("refused again")
        ));
    }

    #[test]
    fn native_close_has_an_attempt_before_any_webview_acknowledges_it() {
        let mut coordinator = WindowCloseCoordinator::default();
        assert!(matches!(coordinator.begin(), WindowCloseStart::Started(1)));
        assert!(matches!(coordinator.begin(), WindowCloseStart::InProgress));
    }

    #[test]
    fn tray_quit_without_a_window_uses_native_dialog_flow() {
        let mut coordinator = QuitCoordinator::default();
        let QuitStart::Started(id) = coordinator.begin() else {
            panic!("starts")
        };
        assert!(matches!(
            coordinator.request_finished(id, false, QuitRequestResult::Conflict(None)),
            QuitAction::AskNative { others: None }
        ));
        assert!(matches!(
            coordinator.resolve_native_consent(true),
            QuitAction::SendForced { attempt_id } if attempt_id == id
        ));
    }

    #[test]
    fn unacknowledged_webview_stops_before_the_next_hub_message() {
        let read_count = Arc::new(AtomicUsize::new(0));
        let (second_read_sender, second_read_received) = mpsc::channel();
        let delivered = Arc::new(Mutex::new(Vec::<Vec<u8>>::new()));
        let delivered_for_channel = delivered.clone();
        let (first_frame_sender, first_frame_received) = mpsc::channel();
        let channel: tauri::ipc::Channel<tauri::ipc::InvokeResponseBody> =
            tauri::ipc::Channel::new(move |body| {
                let tauri::ipc::InvokeResponseBody::Raw(bytes) = body else {
                    panic!("the relay must send raw binary IPC frames");
                };
                delivered_for_channel.lock().unwrap().push(bytes);
                let _ = first_frame_sender.send(());
                Ok(())
            });
        let (hub_sender, mut hub_receiver) = tokio::sync::mpsc::channel(2);
        hub_sender
            .try_send(vec![1; RELAY_CHUNK_BYTES * 2])
            .expect("queue first hub message");
        hub_sender
            .try_send(vec![2; RELAY_CHUNK_BYTES * 2])
            .expect("queue second hub message");
        let (_ack_sender, mut acknowledgements) = tokio::sync::mpsc::channel(1);
        let outstanding = Arc::new(Mutex::new(None));
        let (_close_sender, mut close) = tokio::sync::mpsc::unbounded_channel();
        let reads = read_count.clone();
        let task_outstanding = outstanding.clone();

        let task = tauri::async_runtime::spawn(async move {
            let mut next_sequence = 1;
            while let Some(message) = hub_receiver.recv().await {
                if reads.fetch_add(1, Ordering::SeqCst) == 1 {
                    let _ = second_read_sender.send(());
                }
                let end = relay_hub_ws_binary(
                    message,
                    &channel,
                    41,
                    &mut next_sequence,
                    &mut acknowledgements,
                    &task_outstanding,
                    &mut close,
                )
                .await;
                if !matches!(end, HubWsRelayEnd::Closed) {
                    break;
                }
            }
        });
        first_frame_received
            .recv_timeout(Duration::from_secs(1))
            .expect("the first relay frame reaches the webview");

        // The second hub message is already queued. Wait for the loop to prove
        // it read that message before tearing it down: with the acknowledgement
        // wait removed, this event arrives immediately; with it present, the
        // bounded wait expires while the first IPC frame remains unacknowledged.
        assert!(matches!(
            second_read_received.recv_timeout(Duration::from_millis(250)),
            Err(mpsc::RecvTimeoutError::Timeout)
        ));
        task.abort();

        assert_eq!(
            read_count.load(Ordering::SeqCst),
            1,
            "without an ACK the relay must not read a second hub message"
        );
        let delivered = delivered.lock().unwrap();
        assert_eq!(delivered.len(), 1, "only one IPC frame may await an ACK");
        assert!(
            delivered[0].len() <= RELAY_RESPONSE_FRAME_HEADER_BYTES + RELAY_CHUNK_BYTES + 1,
            "the one pending IPC frame is bounded to its envelope, marker, and 256 KiB payload"
        );
    }

    #[test]
    fn failed_upload_chunk_releases_its_slot() {
        // hub_uploads() is process-wide and sibling tests run on other threads,
        // so the assertion is on this upload's own id, never on the map's size.
        let id = NEXT_RELAY_ID.fetch_add(1, Ordering::Relaxed);
        let (sender, receiver) = mpsc::sync_channel(1);
        drop(receiver);
        let (_response_sender, response) = mpsc::channel();
        hub_uploads()
            .lock()
            .unwrap()
            .insert(id, test_upload(sender, response, id));

        assert!(send_hub_upload_chunk(id, vec![1]).is_err());
        assert!(
            !hub_uploads().lock().unwrap().contains_key(&id),
            "a rejected chunk must release its upload slot"
        );
    }

    #[test]
    fn only_an_explicit_finished_frame_completes_an_upload_body() {
        let (sender, receiver) = mpsc::sync_channel(1);
        sender.try_send(HubUploadFrame::Finished).unwrap();
        let mut reader = HubUploadReader {
            receiver,
            current: std::io::Cursor::new(Vec::new()),
            finished: false,
            aborted: false,
        };
        assert_eq!(reader.read(&mut [0; 1]).unwrap(), 0);

        let (sender, receiver) = mpsc::sync_channel(1);
        sender.try_send(HubUploadFrame::Aborted).unwrap();
        let mut reader = HubUploadReader {
            receiver,
            current: std::io::Cursor::new(Vec::new()),
            finished: false,
            aborted: false,
        };
        assert_eq!(
            reader.read(&mut [0; 1]).unwrap_err().kind(),
            std::io::ErrorKind::Interrupted,
            "a cancelled relay is a request-body error, never EOF"
        );
    }

    #[test]
    fn aborted_upload_never_reaches_the_hub_as_an_empty_request() {
        use std::net::TcpListener;

        // This is deliberately a raw, harmless one-shot listener rather than
        // a hub, so the path names no route. With the old clean-EOF behavior it
        // accepts the request; an aborted first pull must fail before the hub
        // receives an empty request, so the listener observes no connection at all.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let received = std::thread::spawn(move || {
            listener.set_nonblocking(true).unwrap();
            let accept_deadline = Instant::now() + Duration::from_secs(2);
            let (mut socket, _) = loop {
                match listener.accept() {
                    Ok(connection) => break connection,
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        if Instant::now() >= accept_deadline {
                            return None;
                        }
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    Err(error) => panic!("test hub accept failed: {error}"),
                }
            };
            socket
                .set_read_timeout(Some(Duration::from_secs(1)))
                .unwrap();
            let mut bytes = Vec::new();
            let mut buffer = [0; 1024];
            loop {
                match socket.read(&mut buffer) {
                    Ok(0) => break,
                    Ok(count) => bytes.extend_from_slice(&buffer[..count]),
                    Err(error)
                        if matches!(
                            error.kind(),
                            std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock
                        ) =>
                    {
                        break
                    }
                    Err(error) => panic!("test hub read failed: {error}"),
                }
            }
            Some(bytes)
        });
        let (sender, receiver) = mpsc::sync_channel(1);
        sender.try_send(HubUploadFrame::Aborted).unwrap();
        let error = reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(2))
            .build()
            .unwrap()
            .post(format!("http://{address}/api/upload"))
            .body(reqwest::blocking::Body::new(HubUploadReader {
                receiver,
                current: std::io::Cursor::new(Vec::new()),
                finished: false,
                aborted: false,
            }))
            .send()
            .expect_err("an aborted upload must fail the HTTP request");
        assert!(error.is_request() || error.is_body() || error.is_connect());
        let received = received.join().unwrap().unwrap_or_default();
        assert!(
            !received
                .windows(b"\r\n0\r\n\r\n".len())
                .any(|window| window == b"\r\n0\r\n\r\n"),
            "the server-side listener must not observe a completed empty chunked request"
        );
    }

    #[test]
    fn relay_request_command_schema_refuses_an_expanded_body() {
        let error = serde_json::from_str::<RelayHubRequest>(
            r#"{"method":"POST","path":"/api/body","headers":[],"body":[1,2,3]}"#,
        )
        .expect_err("the native command schema must not deserialize numeric body arrays");
        assert!(error.to_string().contains("body"));
    }

    #[test]
    fn concurrent_upload_chunk_command_is_refused_before_waiting_on_the_pipe() {
        let id = NEXT_RELAY_ID.fetch_add(1, Ordering::Relaxed);
        let (sender, _receiver) = mpsc::sync_channel(1);
        sender.try_send(HubUploadFrame::Data(vec![0])).unwrap();
        let (_response_sender, response) = mpsc::channel();
        let upload = test_upload(sender, response, id);
        hub_uploads().lock().unwrap().insert(id, upload.clone());

        let first = std::thread::spawn(move || {
            send_hub_upload_chunk_with_deadline(
                id,
                vec![1],
                Instant::now() + Duration::from_millis(100),
            )
        });
        let claim_deadline = Instant::now() + Duration::from_secs(1);
        while !upload.pipe.lock().unwrap().chunk_in_flight {
            assert!(
                Instant::now() < claim_deadline,
                "first command did not claim the upload"
            );
            std::thread::yield_now();
        }
        let error = send_hub_upload_chunk(id, vec![2])
            .expect_err("a second command must refuse instead of queueing behind the first");
        assert!(error.contains("already has a chunk in flight"));
        assert!(
            first.join().unwrap().is_err(),
            "the intentionally full pipe times out"
        );
    }

    #[test]
    fn accepted_upload_chunk_is_never_discarded_by_any_terminal_reason() {
        for (reason, completes) in [
            (HubUploadEndReason::Finish, true),
            (HubUploadEndReason::Cancel, false),
            (HubUploadEndReason::Expiry, false),
            (HubUploadEndReason::ChunkFailure, false),
        ] {
            let id = NEXT_RELAY_ID.fetch_add(1, Ordering::Relaxed);
            let (sender, receiver) = mpsc::sync_channel(1);
            sender.try_send(HubUploadFrame::Data(vec![0])).unwrap();
            let (_response_sender, response) = mpsc::channel();
            let upload = test_upload(sender, response, id);
            hub_uploads().lock().unwrap().insert(id, upload.clone());

            let accepted_chunk = std::thread::spawn(move || {
                send_hub_upload_chunk_with_deadline(
                    id,
                    vec![1],
                    Instant::now() + Duration::from_secs(1),
                )
            });
            let claim_deadline = Instant::now() + Duration::from_secs(1);
            while !upload.pipe.lock().unwrap().chunk_in_flight {
                assert!(
                    Instant::now() < claim_deadline,
                    "the chunk did not claim the upload"
                );
                std::thread::yield_now();
            }
            let terminal = std::thread::spawn(move || end_hub_upload(id, reason));
            while hub_uploads().lock().unwrap().contains_key(&id) {
                assert!(
                    Instant::now() < claim_deadline,
                    "the terminal transition did not win"
                );
                std::thread::yield_now();
            }

            let mut body = HubUploadReader {
                receiver,
                current: std::io::Cursor::new(Vec::new()),
                finished: false,
                aborted: false,
            };
            let mut bytes = [0; 1];
            assert_eq!(body.read(&mut bytes).unwrap(), 1);
            assert_eq!(bytes, [0]);
            assert!(
                accepted_chunk.join().unwrap().is_ok(),
                "the admitted chunk enters the body pipe"
            );
            assert_eq!(body.read(&mut bytes).unwrap(), 1);
            assert_eq!(bytes, [1], "no terminal reason discards accepted data");
            assert!(
                terminal.join().unwrap().is_some(),
                "one terminal call ends the upload"
            );
            if completes {
                assert_eq!(body.read(&mut bytes).unwrap(), 0);
            } else {
                assert_eq!(
                    body.read(&mut bytes).unwrap_err().kind(),
                    std::io::ErrorKind::Interrupted
                );
            }
        }
    }

    #[test]
    fn stalled_upload_expiry_releases_its_pipe() {
        let id = NEXT_RELAY_ID.fetch_add(1, Ordering::Relaxed);
        let (sender, receiver) = mpsc::sync_channel(1);
        let (_response_sender, response) = mpsc::channel();
        hub_uploads()
            .lock()
            .unwrap()
            .insert(id, test_upload(sender, response, id));

        expire_hub_upload(id);
        assert!(!hub_uploads().lock().unwrap().contains_key(&id));
        assert!(matches!(receiver.try_recv(), Ok(HubUploadFrame::Aborted)));
    }

    #[test]
    fn completed_uploads_leave_no_per_upload_deadlines() {
        let deadlines = HubUploadDeadlines {
            state: Mutex::new(HubUploadDeadlineState::default()),
            changed: Condvar::new(),
        };
        for upload_id in 1..=1_000 {
            deadlines.insert(upload_id);
            deadlines.remove(upload_id);
        }
        assert_eq!(
            deadlines.entry_count(),
            0,
            "finished uploads retain no timer identity"
        );
    }

    #[test]
    fn acknowledgement_requires_an_outstanding_frame() {
        let (sender, mut receiver) = tokio::sync::mpsc::channel(1);
        let outstanding = Mutex::new(None);
        let identity = test_identity(4, 7);

        accept_hub_ws_ack(&sender, &outstanding, identity.clone());
        assert!(
            receiver.try_recv().is_err(),
            "an early ACK must be discarded"
        );

        *outstanding.lock().unwrap() = Some(identity.clone());
        accept_hub_ws_ack(&sender, &outstanding, test_identity(4, 8));
        assert!(
            receiver.try_recv().is_err(),
            "another frame's ACK must be discarded"
        );
        accept_hub_ws_ack(&sender, &outstanding, identity);
        accept_hub_ws_ack(&sender, &outstanding, test_identity(4, 7));
        assert!(
            receiver.try_recv().is_ok(),
            "the outstanding frame gets one ACK"
        );
        assert!(
            receiver.try_recv().is_err(),
            "a duplicate ACK must be discarded"
        );
    }

    #[test]
    fn response_acknowledgements_are_identified_and_nonblocking() {
        let (sender, receiver) = mpsc::sync_channel(1);
        let acknowledgement = RelayResponseAck {
            sender,
            outstanding: Mutex::new(Some(test_identity(3, 7))),
            cancelled: AtomicBool::new(false),
        };

        accept_relay_response_ack(&acknowledgement, &test_identity(3, 6));
        assert!(
            receiver.try_recv().is_err(),
            "a premature sequence is inert"
        );
        accept_relay_response_ack(
            &acknowledgement,
            &RelayFrameIdentity {
                acknowledgement_token: [8; 16],
                ..test_identity(3, 7)
            },
        );
        assert!(
            receiver.try_recv().is_err(),
            "an unpublished token cannot earn credit"
        );
        accept_relay_response_ack(&acknowledgement, &test_identity(3, 7));
        accept_relay_response_ack(&acknowledgement, &test_identity(3, 7));
        assert_eq!(receiver.try_recv(), Ok(false), "one frame receives one ACK");
        assert!(
            receiver.try_recv().is_err(),
            "a duplicate ACK cannot block or queue"
        );
    }

    #[test]
    fn acknowledgement_arriving_during_publication_is_credited() {
        let (sender, receiver) = mpsc::sync_channel(1);
        let acknowledgement = Arc::new(RelayResponseAck {
            sender,
            outstanding: Mutex::new(None),
            cancelled: AtomicBool::new(false),
        });
        let identity = test_identity(3, 7);
        let acknowledgement_for_channel = acknowledgement.clone();
        let identity_for_channel = identity.clone();
        let channel = tauri::ipc::Channel::new(move |_| {
            accept_relay_response_ack(&acknowledgement_for_channel, &identity_for_channel);
            Ok(())
        });

        assert!(publish_relay_response_frame(
            &channel,
            &acknowledgement,
            identity,
            RELAY_RESPONSE_DATA_FRAME,
            b"frame",
        ));
        assert_eq!(
            receiver.try_recv(),
            Ok(false),
            "a synchronous acknowledgement earns the installed credit"
        );
    }

    /// A response relay under test: its acknowledgement state, credit receiver and
    /// a channel that hands every published frame to the test.
    fn response_relay_fixture() -> (
        Arc<RelayResponseAck>,
        mpsc::Receiver<bool>,
        tauri::ipc::Channel<tauri::ipc::InvokeResponseBody>,
        mpsc::Receiver<Vec<u8>>,
    ) {
        let (sender, receiver) = mpsc::sync_channel(1);
        let acknowledgement = Arc::new(RelayResponseAck {
            sender,
            outstanding: Mutex::new(None),
            cancelled: AtomicBool::new(false),
        });
        let (frame_sender, frames) = mpsc::channel();
        let channel = tauri::ipc::Channel::new(move |body| {
            let tauri::ipc::InvokeResponseBody::Raw(bytes) = body else {
                panic!("the relay must send raw binary IPC frames");
            };
            let _ = frame_sender.send(bytes);
            Ok(())
        });
        (acknowledgement, receiver, channel, frames)
    }

    /// The identity and kind a published response frame carries.
    fn published_frame(frame: &[u8]) -> (RelayFrameIdentity, u8) {
        let identity = RelayFrameIdentity {
            relay_id: u64::from_le_bytes(frame[0..8].try_into().unwrap()),
            sequence: u64::from_le_bytes(frame[8..16].try_into().unwrap()),
            acknowledgement_token: frame[16..32].try_into().unwrap(),
        };
        (identity, frame[32])
    }

    #[test]
    fn the_last_frame_of_a_response_is_held_to_its_credit() {
        let (acknowledgement, receiver, channel, frames) = response_relay_fixture();
        let relay = acknowledgement.clone();
        let finished = Arc::new(AtomicBool::new(false));
        let finished_flag = finished.clone();
        let worker = std::thread::spawn(move || {
            stream_relay_response(
                std::io::Cursor::new(b"body".to_vec()),
                &channel,
                &relay,
                &receiver,
                9,
                new_relay_frame_identity,
            );
            finished_flag.store(true, Ordering::SeqCst);
        });

        let (data, kind) = published_frame(&frames.recv_timeout(Duration::from_secs(5)).unwrap());
        assert_eq!(kind, RELAY_RESPONSE_DATA_FRAME);
        accept_relay_response_ack(&acknowledgement, &data);
        let (end, kind) = published_frame(&frames.recv_timeout(Duration::from_secs(5)).unwrap());
        assert_eq!(kind, RELAY_RESPONSE_END_FRAME);

        std::thread::sleep(Duration::from_millis(200));
        assert!(
            !finished.load(Ordering::SeqCst),
            "the relay, and its admission, ended before the webview took the END frame (#219)"
        );
        accept_relay_response_ack(&acknowledgement, &end);
        worker.join().unwrap();
        assert!(finished.load(Ordering::SeqCst));
    }

    #[test]
    fn a_failed_random_source_ends_the_response_with_that_cause() {
        fn no_randomness(_: u64, _: u64) -> Result<RelayFrameIdentity, String> {
            Err("could not create relay acknowledgement identity: no entropy".to_string())
        }
        let (acknowledgement, receiver, channel, frames) = response_relay_fixture();

        stream_relay_response(
            std::io::Cursor::new(b"body".to_vec()),
            &channel,
            &acknowledgement,
            &receiver,
            9,
            no_randomness,
        );

        let frame = frames.try_recv().expect("the relay said why it ended");
        let (identity, kind) = published_frame(&frame);
        assert_eq!(kind, RELAY_RESPONSE_ERROR_FRAME);
        assert_eq!(identity.acknowledgement_token, [0; 16]);
        assert_eq!(
            &frame[RELAY_RESPONSE_FRAME_HEADER_BYTES..],
            b"could not create relay acknowledgement identity: no entropy",
            "the webview must see the real cause, not its own inactivity timeout (#219)"
        );
        assert!(frames.try_recv().is_err());
        assert!(
            acknowledgement.outstanding.lock().unwrap().is_none(),
            "a frame without an unguessable token carries no credit"
        );
    }

    #[test]
    fn an_acknowledgement_taken_before_the_deadline_is_not_lost_to_it() {
        let (acknowledgement, receiver, _channel, _frames) = response_relay_fixture();
        // The webview's acknowledgement has taken the identity, and signals only
        // after the deadline has passed.
        *acknowledgement.outstanding.lock().unwrap() = None;
        let late = acknowledgement.clone();
        let signal = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(300));
            let _ = late.sender.try_send(false);
        });
        assert_eq!(
            await_relay_response_credit(&acknowledgement, &receiver, Duration::from_millis(200)),
            Ok(false),
            "a credited frame failed as a timeout (#219)"
        );
        signal.join().unwrap();

        // A frame nobody took still times out.
        *acknowledgement.outstanding.lock().unwrap() = Some(test_identity(9, 2));
        assert_eq!(
            await_relay_response_credit(&acknowledgement, &receiver, Duration::from_millis(50)),
            Err("desktop response relay acknowledgement timed out".to_string())
        );
    }

    #[test]
    fn concurrent_finish_and_cancel_calls_end_an_upload_once() {
        for reasons in [
            [HubUploadEndReason::Finish, HubUploadEndReason::Finish],
            [HubUploadEndReason::Finish, HubUploadEndReason::Cancel],
        ] {
            let id = NEXT_RELAY_ID.fetch_add(1, Ordering::Relaxed);
            let (sender, _receiver) = mpsc::sync_channel(2);
            let (_response_sender, response) = mpsc::channel();
            hub_uploads()
                .lock()
                .unwrap()
                .insert(id, test_upload(sender, response, id));
            let first = std::thread::spawn(move || end_hub_upload(id, reasons[0]).is_some());
            let second = std::thread::spawn(move || end_hub_upload(id, reasons[1]).is_some());
            assert_eq!(
                usize::from(first.join().unwrap()) + usize::from(second.join().unwrap()),
                1
            );
            assert!(!hub_uploads().lock().unwrap().contains_key(&id));
        }
    }

    #[test]
    fn cancelling_uploads_keeps_admission_until_their_workers_end() {
        let _admission = relay_admission_test_guard();
        let mut releases = Vec::new();
        let mut workers = Vec::new();
        let mut ids = Vec::new();
        for _ in 0..MAX_ACTIVE_HUB_RELAYS {
            let admission = reserve_hub_relay().expect("each worker is admitted up to the bound");
            let id = admission.id();
            let (release, wait) = mpsc::channel();
            workers.push(std::thread::spawn(move || {
                let _admission = admission;
                wait.recv().expect("test worker is released");
            }));
            releases.push(release);
            ids.push(id);

            let (sender, _receiver) = mpsc::sync_channel(1);
            let (_response_sender, response) = mpsc::channel();
            hub_uploads()
                .lock()
                .unwrap()
                .insert(id, test_upload(sender, response, id));
            assert!(end_hub_upload(id, HubUploadEndReason::Cancel).is_some());
            assert!(active_hub_relays().lock().unwrap().contains(&id));
        }
        assert!(
            reserve_hub_relay().is_err(),
            "cancelled workers still occupy the bounded admission"
        );
        assert!(ids
            .iter()
            .all(|id| active_hub_relays().lock().unwrap().contains(id)));
        for release in releases {
            release.send(()).unwrap();
        }
        for worker in workers {
            worker.join().unwrap();
        }
        assert!(ids
            .iter()
            .all(|id| !active_hub_relays().lock().unwrap().contains(id)));
    }

    static RELAY_ADMISSION_TEST_LOCK: Mutex<()> = Mutex::new(());

    /// Serialises the tests that take relay admissions: one of them takes every
    /// slot and expects the next reservation to be refused.
    fn relay_admission_test_guard() -> std::sync::MutexGuard<'static, ()> {
        RELAY_ADMISSION_TEST_LOCK
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// How long the silent hub's client waits for an answer, in place of
    /// `HUB_REQUEST_TIMEOUT`.
    const SILENT_HUB_TIMEOUT: Duration = Duration::from_secs(5);

    /// Establish a hub connection to a listener that never accepts: the
    /// system completes each connection, and the TLS handshake then waits for
    /// an answer that never comes, as on a stuck hub (#726). The client gives
    /// up after `SILENT_HUB_TIMEOUT` and closes first, which is what a
    /// loopback peer needs on Windows (see `let_the_client_close_first`).
    fn install_silent_hub() -> std::net::TcpListener {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let expected_spki = rcgen::KeyPair::generate()
            .unwrap()
            .subject_public_key_info();
        let client = reqwest::blocking::Client::builder()
            .no_proxy()
            .timeout(SILENT_HUB_TIMEOUT)
            .use_preconfigured_tls(pinned_hub_tls_config(expected_spki.clone()).unwrap())
            .build()
            .unwrap();
        *HUB_CONNECTION.lock().unwrap() = Some(HubConnection {
            port: listener.local_addr().unwrap().port(),
            expected_spki,
            client,
        });
        listener
    }

    /// Wakes the test thread that polls a command's future.
    struct UnparkOnWake(std::thread::Thread);

    impl std::task::Wake for UnparkOnWake {
        fn wake(self: Arc<Self>) {
            self.0.unpark();
        }
    }

    /// What a command's future gave when polled to its end on this thread.
    struct PolledCommand<T> {
        /// Its first poll already completed it. A command doing its blocking
        /// work inside the poll would, on whichever thread polls it: with Tauri,
        /// a worker of the async runtime.
        ready_at_first_poll: bool,
        output: T,
    }

    /// Poll a command's future on this thread, as a runtime worker would, until
    /// it completes.
    fn poll_command_on_this_thread<F: std::future::Future>(future: F) -> PolledCommand<F::Output> {
        let waker = std::task::Waker::from(Arc::new(UnparkOnWake(std::thread::current())));
        let mut context = Context::from_waker(&waker);
        let mut future = std::pin::pin!(future);
        let deadline = Instant::now() + SILENT_HUB_TIMEOUT * 3;
        let mut ready_at_first_poll = true;
        loop {
            if let Poll::Ready(output) = future.as_mut().poll(&mut context) {
                return PolledCommand {
                    ready_at_first_poll,
                    output,
                };
            }
            ready_at_first_poll = false;
            let remaining = deadline.saturating_duration_since(Instant::now());
            assert!(!remaining.is_zero(), "the command never completed");
            std::thread::park_timeout(remaining);
        }
    }

    fn assert_hub_request_failed(command: &str, error: Option<String>) {
        let error = error.unwrap_or_else(|| panic!("{command} succeeded against a silent hub"));
        assert!(
            error.starts_with("pinned hub request failed"),
            "{command} failed otherwise than on the silent hub: {error}"
        );
    }

    fn relay_test_request(method: &str, path: &str, port: u16) -> RelayHubRequest {
        RelayHubRequest {
            method: method.to_string(),
            path: path.to_string(),
            port,
            headers: Vec::new(),
        }
    }

    /// #824: a relay command that waited on the hub froze the window, because
    /// Tauri runs a plain `fn` command on the main thread. It runs an `async fn`
    /// command on its async runtime instead, so the relay commands are `async
    /// fn`s, and these tests call them as futures, which keeps them so. Their
    /// waits must not happen inside a poll either, which would hold one of the
    /// runtime's workers: polled while the hub is silent, they are pending, and
    /// they complete later, woken from the thread that did wait.
    #[test]
    fn a_relay_request_waits_for_a_silent_hub_outside_its_poll() {
        let _connection = hub_connection_test_guard();
        let _admission = relay_admission_test_guard();
        let hub = install_silent_hub();
        let port = hub.local_addr().unwrap().port();

        let polled = poll_command_on_this_thread(relay_hub_request(
            relay_test_request("GET", "/api/health", port),
            tauri::ipc::Channel::new(|_| Ok(())),
        ));
        assert!(
            !polled.ready_at_first_poll,
            "relay_hub_request waited for the hub inside its poll"
        );
        assert_hub_request_failed("relay_hub_request", polled.output.err());

        *HUB_CONNECTION.lock().unwrap() = None;
    }

    #[test]
    fn a_relay_upload_waits_for_a_silent_hub_outside_its_poll() {
        let _connection = hub_connection_test_guard();
        let _admission = relay_admission_test_guard();
        let hub = install_silent_hub();
        let port = hub.local_addr().unwrap().port();

        let upload_id = poll_command_on_this_thread(relay_hub_upload_start(relay_test_request(
            "POST",
            "/api/upload",
            port,
        )))
        .output
        .expect("an upload starts without waiting on the hub");

        let polled = poll_command_on_this_thread(relay_hub_upload_finish(
            upload_id.clone(),
            tauri::ipc::Channel::new(|_| Ok(())),
        ));
        assert!(
            !polled.ready_at_first_poll,
            "relay_hub_upload_finish waited for the hub inside its poll"
        );
        assert_hub_request_failed("relay_hub_upload_finish", polled.output.err());

        // Inert: finish has ended the upload.
        poll_command_on_this_thread(relay_hub_upload_cancel(upload_id.clone()));
        assert!(!hub_uploads()
            .lock()
            .unwrap()
            .contains_key(&upload_id.parse::<u64>().unwrap()));

        // The chunk command takes Tauri's raw request, which only Tauri can
        // build, so it is not called here; this keeps it an `async fn` too.
        fn returns_a_future<'a, F: std::future::Future<Output = Result<(), String>>>(
            _command: fn(tauri::ipc::Request<'a>) -> F,
        ) {
        }
        returns_a_future(relay_hub_upload_chunk);

        *HUB_CONNECTION.lock().unwrap() = None;
    }

    #[test]
    fn response_ack_wait_has_a_finite_deadline() {
        let (acknowledgement, receiver, _channel, _frames) = response_relay_fixture();
        *acknowledgement.outstanding.lock().unwrap() = Some(test_identity(9, 1));
        assert!(
            await_relay_response_credit(&acknowledgement, &receiver, Duration::from_millis(1))
                .unwrap_err()
                .contains("acknowledgement timed out")
        );
        assert!(HUB_RELAY_ACK_TIMEOUT <= HUB_REQUEST_TIMEOUT);
    }

    #[test]
    fn response_ack_timeout_is_reported_to_the_waiting_webview() {
        let (acknowledgement, _receiver, _channel, _frames) = response_relay_fixture();
        *acknowledgement.outstanding.lock().unwrap() = Some(test_identity(9, 1));
        // Nothing can signal on this receiver any more: the relay stopped.
        let (sender, receiver) = mpsc::sync_channel::<bool>(1);
        drop(sender);
        assert!(
            await_relay_response_credit(&acknowledgement, &receiver, Duration::from_millis(1))
                .unwrap_err()
                .contains("acknowledgement stopped")
        );
    }

    #[test]
    fn relay_refuses_caller_supplied_framing_and_connection_headers() {
        for header in [
            "Content-Length",
            "Transfer-Encoding",
            "Connection",
            "Upgrade",
        ] {
            let error =
                validate_relay_request_headers(&[(header.to_string(), "value".to_string())])
                    .expect_err("the native request boundary must own HTTP framing");
            assert!(error.contains(header), "error: {error}");
        }
        assert!(validate_relay_request_headers(&[(
            "Content-Type".to_string(),
            "application/json".to_string()
        )])
        .is_ok());
    }

    #[test]
    fn websocket_connect_wait_has_a_finite_deadline() {
        let result = tauri::async_runtime::block_on(wait_for_hub_ws_connect(
            std::future::pending::<Result<(), &str>>(),
            Duration::from_millis(1),
        ));
        assert!(matches!(result, Err(error) if error.contains("timed out")));
    }

    struct PeerThatStoppedReading;

    impl Sink<tokio_tungstenite::tungstenite::Message> for PeerThatStoppedReading {
        type Error = std::io::Error;

        fn poll_ready(
            self: std::pin::Pin<&mut Self>,
            _context: &mut Context<'_>,
        ) -> Poll<Result<(), Self::Error>> {
            Poll::Pending
        }

        fn start_send(
            self: std::pin::Pin<&mut Self>,
            _item: tokio_tungstenite::tungstenite::Message,
        ) -> Result<(), Self::Error> {
            unreachable!("a peer that stopped reading is never ready to send")
        }

        fn poll_flush(
            self: std::pin::Pin<&mut Self>,
            _context: &mut Context<'_>,
        ) -> Poll<Result<(), Self::Error>> {
            Poll::Ready(Ok(()))
        }

        fn poll_close(
            self: std::pin::Pin<&mut Self>,
            _context: &mut Context<'_>,
        ) -> Poll<Result<(), Self::Error>> {
            Poll::Ready(Ok(()))
        }
    }

    #[test]
    fn peer_that_stops_reading_times_out_the_write_and_releases_its_relay_slot() {
        let mut writer = PeerThatStoppedReading;
        let error = tauri::async_runtime::block_on(write_hub_ws_message_with_deadline(
            &mut writer,
            tokio_tungstenite::tungstenite::Message::Binary(vec![1].into()),
            "write",
            Duration::from_millis(1),
        ))
        .expect_err("a non-reading peer must not hold the write forever");
        assert!(error.contains("write timed out"));

        let id = NEXT_RELAY_ID.fetch_add(1, Ordering::Relaxed);
        let (input, _input_receiver) = tokio::sync::mpsc::channel(1);
        let (acknowledgement, _acknowledgement_receiver) = tokio::sync::mpsc::channel(1);
        let (close, _close_receiver) = tokio::sync::mpsc::unbounded_channel();
        hub_ws_relays().lock().unwrap().insert(
            id,
            HubWsRelay {
                input,
                acknowledgement,
                outstanding: Arc::new(Mutex::new(None)),
                close,
            },
        );
        let _ = hub_ws_relays().lock().map(|mut relays| relays.remove(&id));
        assert!(!hub_ws_relays().lock().unwrap().contains_key(&id));
    }

    #[test]
    fn relay_admission_refuses_the_first_request_past_its_limit() {
        let mut relays = HashSet::new();
        for id in 1..=MAX_ACTIVE_HUB_RELAYS as u64 {
            assert!(admit_hub_relay(&mut relays, id));
        }
        assert!(
            !admit_hub_relay(&mut relays, MAX_ACTIVE_HUB_RELAYS as u64 + 1),
            "the surplus relay is refused rather than retained"
        );
        assert_eq!(relays.len(), MAX_ACTIVE_HUB_RELAYS);
    }

    #[test]
    fn response_frames_carry_their_own_relay_identity() {
        let identity = test_identity(41, 3);
        let frame = relay_response_frame(&identity, RELAY_RESPONSE_DATA_FRAME, &[9, 8]);
        assert_eq!(frame.len(), RELAY_RESPONSE_FRAME_HEADER_BYTES + 2);
        assert_eq!(u64::from_le_bytes(frame[0..8].try_into().unwrap()), 41);
        assert_eq!(u64::from_le_bytes(frame[8..16].try_into().unwrap()), 3);
        assert_eq!(&frame[16..32], &[9; 16]);
        assert_eq!(frame[32], RELAY_RESPONSE_DATA_FRAME);
    }

    #[test]
    fn empty_binary_websocket_message_is_forwarded_as_a_terminal_frame() {
        let (frame_sender, frame_received) = mpsc::channel();
        let channel: tauri::ipc::Channel<tauri::ipc::InvokeResponseBody> =
            tauri::ipc::Channel::new(move |body| {
                let tauri::ipc::InvokeResponseBody::Raw(frame) = body else {
                    panic!("the relay must send raw binary IPC frames");
                };
                frame_sender.send(frame).unwrap();
                Ok(())
            });
        let (ack_sender, mut acknowledgements) = tokio::sync::mpsc::channel(1);
        let outstanding = Arc::new(Mutex::new(None));
        let (_close_sender, mut close) = tokio::sync::mpsc::unbounded_channel();
        let pending = outstanding.clone();
        let task = tauri::async_runtime::spawn(async move {
            let mut next_sequence = 1;
            relay_hub_ws_binary(
                Vec::new(),
                &channel,
                41,
                &mut next_sequence,
                &mut acknowledgements,
                &pending,
                &mut close,
            )
            .await
        });

        let frame = frame_received.recv_timeout(Duration::from_secs(1)).unwrap();
        assert_eq!(frame.len(), RELAY_RESPONSE_FRAME_HEADER_BYTES + 1);
        assert_eq!(u64::from_le_bytes(frame[..8].try_into().unwrap()), 41);
        assert_eq!(u64::from_le_bytes(frame[8..16].try_into().unwrap()), 1);
        assert_eq!(frame[32], RELAY_RESPONSE_DATA_FRAME);
        assert_eq!(frame[RELAY_RESPONSE_FRAME_HEADER_BYTES], 1);
        let deadline = Instant::now() + Duration::from_secs(1);
        let identity = loop {
            if let Some(identity) = outstanding.lock().unwrap().clone() {
                break identity;
            }
            assert!(
                Instant::now() < deadline,
                "published frame did not earn its credit"
            );
            std::thread::yield_now();
        };
        ack_sender.try_send(identity).unwrap();
        assert!(matches!(
            tauri::async_runtime::block_on(task).unwrap(),
            HubWsRelayEnd::Closed
        ));
    }

    /// A page busy mounting its terminals acknowledges late, and sends an
    /// ATTACH and a RESIZE for each meanwhile. The relay used to stop reading
    /// what the page sent while it waited for that acknowledgement, the input
    /// queue overflowed, and the relay was closed under every pending attach.
    #[test]
    fn what_the_webview_sends_reaches_the_hub_while_a_frame_awaits_its_acknowledgement() {
        tauri::async_runtime::block_on(async {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            let hub = tauri::async_runtime::spawn(async move {
                let (tcp, _) = listener.accept().await.unwrap();
                let mut socket = tokio_tungstenite::accept_async(tcp).await.unwrap();
                // One frame the webview will never acknowledge.
                #[cfg(windows)]
                let bytes = rmp_serde::to_vec_named(&serde_json::json!({
                    "type": "LAUNCH_PROFILES_CHANGED"
                }))
                .unwrap();
                #[cfg(not(windows))]
                let bytes = vec![7; 16];
                socket
                    .send(tokio_tungstenite::tungstenite::Message::Binary(
                        bytes.into(),
                    ))
                    .await
                    .unwrap();
                let mut received = Vec::new();
                while received.len() < 5 {
                    match socket.next().await {
                        Some(Ok(tokio_tungstenite::tungstenite::Message::Binary(bytes))) => {
                            received.push(bytes.to_vec());
                        }
                        Some(Ok(_)) => {}
                        _ => break,
                    }
                }
                received
            });

            let (client, _) = tokio_tungstenite::connect_async(format!("ws://{address}"))
                .await
                .unwrap();
            let (delivered_sender, delivered) = mpsc::channel();
            let channel: tauri::ipc::Channel<tauri::ipc::InvokeResponseBody> =
                tauri::ipc::Channel::new(move |_| {
                    let _ = delivered_sender.send(());
                    Ok(())
                });
            let (input_sender, input) = tokio::sync::mpsc::channel(HUB_WS_INPUT_QUEUE_MESSAGES);
            let (_ack_sender, acknowledgement) = tokio::sync::mpsc::channel(1);
            let (_close_sender, close) = tokio::sync::mpsc::unbounded_channel();
            let explorer_menu = explorer_menu::ExplorerMenu::default();
            #[cfg(windows)]
            {
                explorer_menu.document_started();
                assert!(explorer_menu.begin(1, 1).unwrap());
            }
            let relay = tauri::async_runtime::spawn(relay_hub_ws_stream(
                client,
                channel,
                41,
                HubWsRelayReceivers {
                    input,
                    acknowledgement,
                    close,
                },
                Arc::new(Mutex::new(None)),
                explorer_menu.clone(),
            ));

            // The hub's frame is with the webview, unacknowledged.
            delivered.recv_timeout(Duration::from_secs(2)).unwrap();
            #[cfg(windows)]
            assert!(
                !explorer_menu.begin(1, 1).unwrap(),
                "the pending Explorer refresh must already have been invalidated"
            );
            for n in 0..5_u8 {
                tokio::time::timeout(Duration::from_secs(2), input_sender.send(vec![n]))
                    .await
                    .expect("the relay stopped taking what the webview sends")
                    .unwrap();
            }
            let received = tokio::time::timeout(Duration::from_secs(2), hub)
                .await
                .expect("the hub never received what the webview sent")
                .unwrap();
            assert_eq!(received, (0..5_u8).map(|n| vec![n]).collect::<Vec<_>>());
            relay.abort();
        });
    }

    /// A hub's end of the relay's WebSocket, over TLS with `key_pair`'s key. Reads
    /// give up after 10 s.
    fn accept_hub_ws(
        listener: std::net::TcpListener,
        key_pair: &rcgen::KeyPair,
    ) -> tokio_tungstenite::tungstenite::WebSocket<
        rustls::StreamOwned<rustls::ServerConnection, std::net::TcpStream>,
    > {
        use rustls::pki_types::{PrivateKeyDer, PrivatePkcs8KeyDer};
        let certificate = rcgen::CertificateParams::new(Vec::<String>::new())
            .unwrap()
            .self_signed(key_pair)
            .unwrap()
            .der()
            .clone();
        let config = rustls::ServerConfig::builder()
            .with_no_client_auth()
            .with_single_cert(
                vec![certificate],
                PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(key_pair.serialize_der())),
            )
            .unwrap();
        let (socket, _) = listener.accept().unwrap();
        socket
            .set_read_timeout(Some(Duration::from_secs(10)))
            .unwrap();
        let connection = rustls::ServerConnection::new(Arc::new(config)).unwrap();
        let mut limits = tokio_tungstenite::tungstenite::protocol::WebSocketConfig::default();
        limits.max_message_size = None;
        limits.max_frame_size = None;
        tokio_tungstenite::tungstenite::accept_with_config(
            rustls::StreamOwned::new(connection, socket),
            Some(limits),
        )
        .unwrap()
    }

    /// A registered relay, gone with the test that made it, a failed one included.
    struct RunningRelay {
        id: u64,
        task: tauri::async_runtime::JoinHandle<()>,
    }

    impl Drop for RunningRelay {
        fn drop(&mut self) {
            self.task.abort();
            if let Ok(mut relays) = hub_ws_relays().lock() {
                relays.remove(&self.id);
            }
        }
    }

    /// An upload names all its files in one message, and its answer does too
    /// (#1459). The relay takes them for bytes: these have the size of a list of
    /// 5,000 files with paths of 60 characters, and of the answer to 6,098 files
    /// that are all at the destination already.
    #[test]
    fn messages_as_long_as_an_upload_of_thousands_of_files_cross_the_relay_both_ways() {
        use tauri::ipc::InvokeBody::Raw;
        use tokio_tungstenite::tungstenite::{Error, Message};
        const LIST_BYTES: usize = 525_138;
        const ANSWER_BYTES: usize = 524_303;
        let key_pair = rcgen::KeyPair::generate().unwrap();
        let expected_spki = key_pair.subject_public_key_info();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let hub = std::thread::spawn(move || {
            let mut socket = accept_hub_ws(listener, &key_pair);
            let list = socket.read().unwrap().into_data();
            socket
                .send(Message::Binary(vec![6; ANSWER_BYTES].into()))
                .unwrap();
            // The head alone of a frame one byte over 100 MiB.
            let mut head = vec![0x82, 127];
            head.extend(104_857_601_u64.to_be_bytes());
            std::io::Write::write_all(socket.get_mut(), &head).unwrap();
            std::io::Write::flush(socket.get_mut()).unwrap();
            let closed = loop {
                match socket.read() {
                    Ok(_) => {}
                    Err(Error::Io(error)) => {
                        break !matches!(
                            error.kind(),
                            std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                        )
                    }
                    Err(_) => break true,
                }
            };
            (list, closed)
        });

        let ipc = RelayIpc::new();
        let id = NEXT_RELAY_ID.fetch_add(1, Ordering::Relaxed);
        let (event_sender, events) = mpsc::channel();
        let channel: tauri::ipc::Channel<tauri::ipc::InvokeResponseBody> =
            tauri::ipc::Channel::new(move |body| {
                let _ = event_sender.send(body);
                Ok(())
            });
        let (input_sender, input) = tokio::sync::mpsc::channel(HUB_WS_INPUT_QUEUE_MESSAGES);
        let (acknowledgement_sender, acknowledgement) = tokio::sync::mpsc::channel(1);
        let (close_sender, close) = tokio::sync::mpsc::unbounded_channel();
        let outstanding = Arc::new(Mutex::new(None));
        let socket = tauri::async_runtime::block_on(dial_hub_ws(port, expected_spki)).unwrap();
        hub_ws_relays().lock().unwrap().insert(
            id,
            HubWsRelay {
                input: input_sender,
                acknowledgement: acknowledgement_sender.clone(),
                outstanding: outstanding.clone(),
                close: close_sender,
            },
        );
        let relay = RunningRelay {
            id,
            task: tauri::async_runtime::spawn(relay_hub_ws_stream(
                socket,
                channel,
                id,
                HubWsRelayReceivers {
                    input,
                    acknowledgement,
                    close,
                },
                outstanding.clone(),
                explorer_menu::ExplorerMenu::default(),
            )),
        };

        let sent = ipc.invoke(
            "relay_hub_ws_send",
            ("x-lasterm-ws-id", id),
            Raw(vec![5; LIST_BYTES]),
        );
        assert_eq!(sent, Ok(()), "the relay took the list");

        let mut answer = Vec::new();
        let mut markers = Vec::new();
        let refusal = loop {
            match events
                .recv_timeout(Duration::from_secs(10))
                .expect("the relay says something")
            {
                tauri::ipc::InvokeResponseBody::Raw(frame) => {
                    markers.push(frame[RELAY_RESPONSE_FRAME_HEADER_BYTES]);
                    answer.extend_from_slice(&frame[RELAY_RESPONSE_FRAME_HEADER_BYTES + 1..]);
                    let deadline = Instant::now() + Duration::from_secs(2);
                    let identity = loop {
                        if let Some(identity) = outstanding.lock().unwrap().clone() {
                            break identity;
                        }
                        assert!(Instant::now() < deadline, "the frame earned no credit");
                        std::thread::yield_now();
                    };
                    accept_hub_ws_ack(&acknowledgement_sender, &outstanding, identity);
                }
                tauri::ipc::InvokeResponseBody::Json(event) => break event,
            }
        };

        assert!(
            answer == vec![6; ANSWER_BYTES],
            "the webview got the whole answer"
        );
        assert_eq!(markers, [0, 0, 1], "only its last piece says it is the end");
        assert!(
            refusal.contains("transport_error") && refusal.contains("104857601"),
            "a frame over 100 MiB is refused as it states its size: {refusal}"
        );
        let (list, closed) = hub.join().unwrap();
        assert!(list == vec![5; LIST_BYTES], "the hub got the whole list");
        assert!(closed, "the refusal closed the connection to the hub");
        drop(relay);
    }

    #[test]
    fn acknowledged_webview_reads_the_next_hub_message() {
        let read_count = Arc::new(AtomicUsize::new(0));
        let (second_read_sender, second_read_received) = mpsc::channel();
        let (frame_sender, frame_received) = mpsc::channel();
        let channel: tauri::ipc::Channel<tauri::ipc::InvokeResponseBody> =
            tauri::ipc::Channel::new(move |body| {
                let tauri::ipc::InvokeResponseBody::Raw(_) = body else {
                    panic!("the relay must send raw binary IPC frames");
                };
                let _ = frame_sender.send(());
                Ok(())
            });
        let (hub_sender, mut hub_receiver) = tokio::sync::mpsc::channel(2);
        hub_sender
            .try_send(vec![1; RELAY_CHUNK_BYTES * 2])
            .expect("queue first hub message");
        hub_sender
            .try_send(vec![2; RELAY_CHUNK_BYTES * 2])
            .expect("queue second hub message");
        let (ack_sender, mut acknowledgements) = tokio::sync::mpsc::channel(1);
        let outstanding = Arc::new(Mutex::new(None));
        let (_close_sender, mut close) = tokio::sync::mpsc::unbounded_channel();
        let reads = read_count.clone();
        let task_outstanding = outstanding.clone();

        let task = tauri::async_runtime::spawn(async move {
            let mut next_sequence = 1;
            while let Some(message) = hub_receiver.recv().await {
                if reads.fetch_add(1, Ordering::SeqCst) == 1 {
                    let _ = second_read_sender.send(());
                }
                let end = relay_hub_ws_binary(
                    message,
                    &channel,
                    41,
                    &mut next_sequence,
                    &mut acknowledgements,
                    &task_outstanding,
                    &mut close,
                )
                .await;
                if !matches!(end, HubWsRelayEnd::Closed) {
                    break;
                }
            }
        });

        for _ in 0..2 {
            frame_received
                .recv_timeout(Duration::from_secs(1))
                .expect("the first hub message reaches the webview in bounded frames");
            let deadline = Instant::now() + Duration::from_secs(1);
            let identity = loop {
                if let Some(identity) = outstanding.lock().unwrap().clone() {
                    break identity;
                }
                assert!(
                    Instant::now() < deadline,
                    "published frame did not earn its credit"
                );
                std::thread::yield_now();
            };
            ack_sender
                .try_send(identity)
                .expect("acknowledge the delivered IPC frame");
        }
        second_read_received
            .recv_timeout(Duration::from_secs(1))
            .expect("acknowledging every first-message frame lets the relay read the second");
        task.abort();

        assert_eq!(
            read_count.load(Ordering::SeqCst),
            2,
            "after its first message is acknowledged the relay reads the queued second message"
        );
    }

    // ─── Build channel (#1084) ───────────────────────────────────────────────

    // AC2. Mutation: one of the names left spelled `lasterm` (red on its dev case).
    #[test]
    fn the_desktop_names_follow_the_channel() {
        assert_eq!(
            desktop_raise_pipe_name("lasterm", "alice"),
            r"\\.\pipe\lasterm-desktop-raise-alice"
        );
        assert_eq!(
            desktop_raise_pipe_name("lasterm-dev", "alice"),
            r"\\.\pipe\lasterm-dev-desktop-raise-alice"
        );
        let local = PathBuf::from("local");
        for base in ["lasterm", "lasterm-dev"] {
            assert_eq!(
                hub_pin_store_path_in(&local, base),
                local.join(base).join("identity").join(HUB_PIN_STORE_FILE)
            );
            assert_eq!(hub_log_dir_in(&local, base), local.join(base));
        }
        let directory = instance_test_dir("channel-app-data");
        assert_eq!(
            windows_lasterm_config_dir_for_environment(
                Some(directory.path().as_os_str()),
                "lasterm-dev"
            )
            .unwrap(),
            directory.join("lasterm-dev")
        );
        assert_eq!(
            windows_lasterm_state_dir_for_environment(
                Some(directory.path().as_os_str()),
                "lasterm-dev"
            )
            .unwrap(),
            directory.join("lasterm-dev")
        );
    }

    #[test]
    fn the_logs_folder_opened_exists_and_is_named_as_it_really_is() {
        let state_dir = instance_test_dir("logs-folder");
        let root = std::fs::canonicalize(state_dir.path()).unwrap();
        let root = root.to_str().unwrap();
        let root = Path::new(root.strip_prefix(r"\\?\").unwrap_or(root));
        let real = root.join("real");
        std::fs::create_dir(&real).unwrap();
        // Another name of the same folder.
        let alias = root.join("alias");
        #[cfg(windows)]
        assert!(std::process::Command::new("cmd")
            .args(["/c", "mklink", "/J"])
            .args([&alias, &real])
            .status()
            .unwrap()
            .success());
        #[cfg(unix)]
        std::os::unix::fs::symlink(&real, &alias).unwrap();

        let mut opened = Vec::new();
        for state_dir in [&real, &alias] {
            logs_folder::open_in(state_dir, |folder| {
                assert!(folder.is_dir(), "{} was not created", folder.display());
                opened.push(folder.to_path_buf());
                Ok(())
            })
            .unwrap();
        }

        let expected = real.join("logs");
        assert_eq!(opened, [expected.clone(), expected.clone()]);
        #[cfg(unix)]
        assert_eq!(std::fs::metadata(&expected).unwrap().mode() & 0o777, 0o700);
    }

    #[test]
    fn a_logs_folder_that_cannot_be_created_opens_nothing() {
        let state_dir = instance_test_dir("logs-folder-file");
        std::fs::write(state_dir.join("logs"), "").unwrap();
        assert!(logs_folder::open_in(state_dir.path(), |_| panic!("opened")).is_err());
    }

    #[test]
    fn the_windows_lock_follows_the_channel() {
        let local_app_data = instance_test_dir("channel-local-app-data");
        let lock_path = windows_desktop_instance_lock_path(
            Some(local_app_data.path().to_path_buf().into()),
            "lasterm-dev",
        )
        .unwrap();
        assert_eq!(
            lock_path,
            local_app_data
                .join("lasterm-dev")
                .join("runtime")
                .join("desktop-instance.lock")
        );
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn the_unix_directories_follow_the_channel_with_xdg_and_with_home() {
        let xdg = std::ffi::OsStr::new("/xdg");
        let home = std::ffi::OsStr::new("/home/jane");
        for base in ["lasterm", "lasterm-dev"] {
            assert_eq!(
                unix_lasterm_config_dir_for_environment(Some(xdg), Some(home), base).unwrap(),
                PathBuf::from("/xdg").join(base)
            );
            assert_eq!(
                unix_lasterm_config_dir_for_environment(None, Some(home), base).unwrap(),
                PathBuf::from("/home/jane/.config").join(base)
            );
            assert_eq!(
                unix_lasterm_state_dir_for_environment(Some(xdg), Some(home), base).unwrap(),
                PathBuf::from("/xdg").join(base)
            );
            assert_eq!(
                unix_lasterm_state_dir_for_environment(None, Some(home), base).unwrap(),
                PathBuf::from("/home/jane/.local/state").join(base)
            );
        }
    }

    // The tests are built like any build, from LASTERM_CHANNEL: these name what
    // that build's channel gives.
    fn expected_channel() -> channel::Channel {
        if env!("LASTERM_BUILD_CHANNEL") == "release" {
            channel::Channel::Release
        } else {
            channel::Channel::Dev
        }
    }

    #[cfg(unix)]
    #[test]
    fn the_unix_runtime_directory_follows_the_channel() {
        assert_eq!(
            unix_desktop_runtime_dir(1000),
            PathBuf::from(format!("/tmp/{}-1000", expected_channel().base_name()))
        );
    }

    // AC7. Mutation: the channel not passed to the hub.
    #[test]
    fn the_hub_is_started_with_the_build_channel() {
        assert_eq!(
            hub_start_args(channel::Channel::Dev),
            ["start", "--exit-with-stdin", "--channel", "dev"]
        );
        assert_eq!(
            hub_start_args(channel::Channel::Release),
            ["start", "--exit-with-stdin", "--channel", "release"]
        );
    }

    // AC14. Mutation: the show item left "Show Lasterm".
    #[test]
    fn the_tray_show_item_names_the_channels_product() {
        assert_eq!(
            show_label(channel::Channel::Release, messages::ENGLISH),
            "Show Lasterm"
        );
        assert_eq!(
            show_label(channel::Channel::Dev, messages::ENGLISH),
            "Show Lasterm Dev"
        );
    }

    // AC11, the compiled identity. Mutation: the identity merged only by
    // build-desktop.ps1, so a plain cargo build keeps the release's.
    #[test]
    fn the_compiled_identity_is_the_build_channels() {
        let context: tauri::Context<tauri::test::MockRuntime> = app_context();
        let config = context.config();
        let (identifier, product_name) = match expected_channel() {
            channel::Channel::Release => ("app.lasterm.desktop", "Lasterm"),
            channel::Channel::Dev => ("app.lasterm.desktop.dev", "Lasterm Dev"),
        };
        assert_eq!(config.identifier, identifier);
        assert_eq!(config.product_name.as_deref(), Some(product_name));
        assert_eq!(config.app.windows[0].title, product_name);
    }

    // The installers' identity: tauri.dev.conf.json, which tauri-channel.mjs
    // passes the Tauri CLI when a dev build bundles, names what build.rs
    // compiles in. Mutation: the file's identifier or name drifting from the
    // build script's.
    #[test]
    fn the_dev_installer_config_names_the_dev_identity() {
        let file: serde_json::Value =
            serde_json::from_str(include_str!("../../tauri.dev.conf.json")).unwrap();
        let (identifier, product_name) = build_channel::channel_identity("dev");
        assert_eq!(
            file,
            serde_json::json!({ "identifier": identifier, "productName": product_name })
        );
    }

    // AC4, the desktop's rule.
    #[test]
    fn the_build_script_reads_the_channel_like_every_component() {
        assert_eq!(
            build_channel::channel_from_value(Some("release")),
            "release"
        );
        for value in [None, Some(""), Some("Release"), Some("dev"), Some("x")] {
            assert_eq!(build_channel::channel_from_value(value), "dev", "{value:?}");
        }
    }

    // AC11, the merge. Mutations: the channel's keys replace the CLI's whole
    // value (the foreign key lost); the CLI's identity wins.
    #[test]
    fn the_build_script_merges_the_channel_into_the_clis_tauri_config() {
        let cli = r#"{"build":{"devUrl":"http://localhost:9999"},"identifier":"some.other.id","productName":"Other"}"#;
        let base = serde_json::json!({
            "identifier": "app.lasterm.desktop",
            "app": { "windows": [{ "label": "main", "title": "Lasterm", "width": 1280 }] }
        });
        let merged: serde_json::Value = serde_json::from_str(
            &build_channel::merge_channel_config(Some(cli), &base, "dev").unwrap(),
        )
        .unwrap();
        assert_eq!(merged["build"]["devUrl"], "http://localhost:9999");
        assert_eq!(merged["identifier"], "app.lasterm.desktop.dev");
        assert_eq!(merged["productName"], "Lasterm Dev");
        assert_eq!(
            merged["app"]["windows"],
            serde_json::json!([{ "label": "main", "title": "Lasterm Dev", "width": 1280 }])
        );

        let release: serde_json::Value = serde_json::from_str(
            &build_channel::merge_channel_config(None, &base, "release").unwrap(),
        )
        .unwrap();
        assert_eq!(release["identifier"], "app.lasterm.desktop");
        assert_eq!(release["productName"], "Lasterm");
        assert_eq!(release["app"]["windows"][0]["title"], "Lasterm");
    }

    /// The plans the download engine refuses, through the command the page calls
    /// (#840): nothing is created, though a good folder comes first.
    #[test]
    fn start_host_download_refuses_a_bad_plan() {
        let bench = crate::download_engine::tests::Bench::new();
        let app = tauri::test::mock_builder()
            .manage(download_commands::Downloads(bench.engine.clone()))
            .invoke_handler(tauri::generate_handler![
                download_commands::start_host_download
            ])
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("build the mock app");
        let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .expect("open the mock webview");
        let folder = bench.request(&["x"]).folder_id;
        let start = |folder: &str, items: serde_json::Value| {
            let body = serde_json::json!({ "request": {
                "folder_id": folder,
                "label": "docs",
                "host_id": "01HOST",
                "host_name": "raspberrypi",
                "terminal": "01TERMINAL",
                "items": items,
                "count_id": null,
                "existing": null,
            }});
            let url = if cfg!(windows) {
                "http://tauri.localhost"
            } else {
                "tauri://localhost"
            };
            tauri::test::get_ipc_response(
                &webview,
                tauri::webview::InvokeRequest {
                    cmd: "start_host_download".into(),
                    callback: tauri::ipc::CallbackFn(0),
                    error: tauri::ipc::CallbackFn(1),
                    url: url.parse().unwrap(),
                    body: tauri::ipc::InvokeBody::Json(body),
                    headers: Default::default(),
                    invoke_key: tauri::test::INVOKE_KEY.to_string(),
                },
            )
            .map(|response| response.deserialize::<String>().unwrap())
            .map_err(|error| error.as_str().unwrap().to_string())
        };
        let item = |name: &str, parent: Option<u32>, kind: &str| {
            serde_json::json!({
                "name": name, "parent": parent, "kind": kind, "source": "/x", "size": null
            })
        };
        let good = item("good", None, "directory");
        let created = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let steps = created.clone();
        bench.disk.hook(move |_, _| {
            steps.fetch_add(1, Ordering::SeqCst);
            download_engine::tests::Act::Go
        });
        let mut names = vec!["a/b", "../a", "..", ".", ""];
        if cfg!(windows) {
            names.extend(["a\\b", "a:b"]);
        }
        let mut bad: Vec<_> = names
            .into_iter()
            .map(|name| ("INVALID_PATH: ", vec![item(name, Some(0), "file")]))
            .collect();
        // Itself, a later item, and a file are no earlier folder.
        for items in [
            vec![item("a", Some(1), "file")],
            vec![item("a", Some(2), "file"), item("later", None, "directory")],
            vec![item("f", None, "file"), item("a", Some(1), "file")],
        ] {
            bad.push(("INVALID_PLAN: ", items));
        }
        for (code, items) in bad {
            let mut plan = vec![good.clone()];
            plan.extend(items);
            let refused = start(&folder, plan.clone().into()).unwrap_err();
            assert!(refused.starts_with(code), "{plan:?}: {refused}");
        }
        let refused = start("0000", serde_json::json!([good])).unwrap_err();
        assert!(refused.starts_with("UNKNOWN_FOLDER: "), "{refused}");
        bench.engine.tick();
        bench.until_still();
        assert_eq!(bench.tree(), [""; 0]);
        assert_eq!(bench.record_files().len(), 0);
        assert_eq!(created.load(Ordering::SeqCst), 0, "no step on the disk");
        // And a good one is taken, by the same way.
        let id = start(&folder, serde_json::json!([good])).unwrap();
        bench.until_status(&id, download_engine::Status::Ended);
        assert_eq!(bench.tree(), ["good/"]);
    }
}
