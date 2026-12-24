//! Downloads from a terminal's host (#840): the shell asks where with its
//! native dialog, then streams the hub's bytes to disk itself; the page gets
//! progress and the outcome, never the bytes.
//!
//! A file is written to a partial beside its target,
//! `.<name>.<16 hex>.lasterm-download`, created exclusively, and placed only
//! once whole: over the target when the dialog asked about replacing it and
//! the target is still the one it was then, otherwise without replacing
//! (a hard link, or an exclusive copy where hard links are unsupported). A
//! name taken meanwhile is never replaced: the partial is kept and named.
//!
//! Nothing here logs a path or a name: they are the user's.

use crate::download_disk::{name_taken, step_unsupported, Disk, FileId, Known, Seen};
use crate::download_record::Answer;
use crate::native_messages as messages;
use std::collections::VecDeque;
use std::fs::{File, OpenOptions};
use std::future::Future;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

/// The most bytes a name may hold, as most file systems allow.
pub(crate) const MAX_NAME_BYTES: usize = 255;

/// How often the page hears of one download's progress.
pub(crate) const PROGRESS_EVERY: Duration = Duration::from_millis(250);

/// How long a download waits for the hub's next bytes before it fails.
pub(crate) const IDLE_LIMIT: Duration = Duration::from_secs(60);

/// How often a download that waits for the hub looks whether it was cancelled.
const CANCEL_CHECK: Duration = Duration::from_millis(100);

/// How long the download client waits to connect to the hub.
pub(crate) const CONNECT_LIMIT: Duration = Duration::from_secs(10);

/// How many times a placement retries a file another program holds.
pub(crate) const PLACE_ATTEMPTS: u32 = 3;

/// The pause between those attempts.
pub(crate) const PLACE_RETRY_PAUSE: Duration = Duration::from_millis(100);

/// The bytes one write takes from the hub's response.
const CHUNK_BYTES: usize = 256 * 1024;

/// What a file was when the dialog returned: kept to tell later whether it is
/// still the one the person agreed to replace.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Identity {
    pub size: u64,
    pub modified: Option<SystemTime>,
    /// A regular file; otherwise a link, a folder or anything else under that name.
    pub is_file: bool,
}

/// How a download ended, as the page hears it.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case", tag = "outcome")]
pub(crate) enum Outcome {
    Done {
        final_name: String,
        /// The partial that could not be removed once the file was placed, left beside it.
        kept_partial: Option<String>,
    },
    Failed {
        error: String,
        code: Option<String>,
    },
    Cancelled,
}

/// The file system operations a placement uses, so that tests can make them fail.
pub(crate) trait PlaceOps: Send + Sync {
    fn hard_link(&self, from: &Path, to: &Path) -> std::io::Result<()>;
    fn rename(&self, from: &Path, to: &Path) -> std::io::Result<()>;
    fn copy_new(&self, from: &Path, to: &Path) -> std::io::Result<()>;
    fn remove(&self, path: &Path) -> std::io::Result<()>;
    fn pause(&self, duration: Duration);
}

/// The real file system.
pub(crate) struct RealOps;

impl PlaceOps for RealOps {
    #[expect(
        clippy::disallowed_methods,
        reason = "places a download the person chose a folder for, never a protected file"
    )]
    fn hard_link(&self, from: &Path, to: &Path) -> std::io::Result<()> {
        std::fs::hard_link(from, to)
    }

    #[expect(
        clippy::disallowed_methods,
        reason = "places a download the person chose a folder for, never a protected file"
    )]
    fn rename(&self, from: &Path, to: &Path) -> std::io::Result<()> {
        std::fs::rename(from, to)
    }

    #[expect(
        clippy::disallowed_methods,
        reason = "copies a download into a folder the person chose, never a protected file"
    )]
    fn copy_new(&self, from: &Path, to: &Path) -> std::io::Result<()> {
        copy_into_new(&mut File::open(from)?, to)
    }

    #[expect(
        clippy::disallowed_methods,
        reason = "removes a partial download the shell created itself"
    )]
    fn remove(&self, path: &Path) -> std::io::Result<()> {
        std::fs::remove_file(path)
    }

    fn pause(&self, duration: Duration) {
        std::thread::sleep(duration);
    }
}

/// Copy `source` into a new file `to`, created exclusively; a copy that fails
/// removes what it wrote, so no half file stays under the name.
#[expect(
    clippy::disallowed_methods,
    reason = "copies a download into a folder the person chose, never a protected file"
)]
pub(crate) fn copy_into_new(source: &mut impl Read, to: &Path) -> std::io::Result<()> {
    let mut target = OpenOptions::new().write(true).create_new(true).open(to)?;
    let copied = std::io::copy(source, &mut target).and_then(|_| target.sync_all());
    if let Err(error) = copied {
        drop(target);
        let _ = std::fs::remove_file(to);
        return Err(error);
    }
    Ok(())
}

/// `name` cut at a character boundary to at most `bytes` UTF-8 bytes, keeping at least one character.
fn cut_to_bytes(name: &str, bytes: usize) -> &str {
    let mut end = 0;
    for (index, character) in name.char_indices() {
        let next = index + character.len_utf8();
        if next > bytes {
            break;
        }
        end = next;
    }
    if end == 0 {
        let first = name.chars().next().map_or(0, char::len_utf8);
        return &name[..first];
    }
    &name[..end]
}

/// The partial a file is written to beside its target: `.<name>.<16 hex>.lasterm-download`,
/// the name cut so the whole fits `MAX_NAME_BYTES`, as the hub's upload temporaries are.
pub(crate) fn partial_name(name: &str, hex: &str) -> String {
    let tail = format!(".{hex}.lasterm-download");
    let room = MAX_NAME_BYTES.saturating_sub(1 + tail.len());
    format!(".{}{tail}", cut_to_bytes(name, room))
}

/// 16 random hex digits.
pub(crate) fn random_hex() -> String {
    let mut bytes = [0u8; 8];
    getrandom::fill(&mut bytes).unwrap_or_else(|_| {
        let nanos = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos());
        bytes.copy_from_slice(&(nanos as u64).to_le_bytes());
    });
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// What is at `path` now, not following a link; None when nothing is there or it cannot be read.
#[expect(
    clippy::disallowed_methods,
    reason = "looks at a download's target in a folder the person chose"
)]
pub(crate) fn identity_of(path: &Path) -> Option<Identity> {
    let metadata = std::fs::symlink_metadata(path).ok()?;
    Some(Identity {
        size: metadata.len(),
        modified: metadata.modified().ok(),
        is_file: metadata.is_file(),
    })
}

/// `path` in the form a long path needs on Windows (`\\?\C:\…`); unchanged elsewhere.
pub(crate) fn long_path(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        let text = path.as_os_str().to_string_lossy();
        if text.starts_with(r"\\?\") {
            return path.to_path_buf();
        }
        if let Some(share) = text.strip_prefix(r"\\") {
            return PathBuf::from(format!(r"\\?\UNC\{share}"));
        }
        if path.is_absolute() {
            return PathBuf::from(format!(r"\\?\{text}"));
        }
    }
    path.to_path_buf()
}

/// The bytes a download reads, and what the hub said of them.
pub(crate) trait Source: Read {
    fn status(&self) -> u16;
    fn content_length(&self) -> Option<u64>;
    /// The response's ETag, for the page to record.
    fn etag(&self) -> Option<String> {
        None
    }
    /// The error code the hub's JSON refusal names, in either of its shapes:
    /// `{ error: { code, message } }` from a route, `{ error: "<code>" }` from
    /// the auth hook, with the route's message when it gave one.
    fn refusal(&mut self) -> (Option<String>, Option<String>) {
        let mut body = Vec::new();
        let _ = self.take(64 * 1024).read_to_end(&mut body);
        let Ok(value) = serde_json::from_slice::<serde_json::Value>(&body) else {
            return (None, None);
        };
        let Some(error) = value.get("error") else {
            return (None, None);
        };
        let code = error
            .get("code")
            .and_then(|code| code.as_str())
            .or_else(|| error.as_str())
            .map(str::to_string);
        let message = error
            .get("message")
            .and_then(|message| message.as_str())
            .map(str::to_string);
        (code, message)
    }
}

/// The hub's answer to `fetch`. A cancel ends any wait for its bytes, and
/// dropping it closes the connection: the hub learns at once that nobody reads.
pub(crate) struct HubResponse<'a> {
    response: reqwest::Response,
    /// What came and was not read yet.
    left: VecDeque<u8>,
    cancel: &'a AtomicBool,
}

/// Ask the hub for `url` with the desktop's bearer. None once `cancel` is set.
pub(crate) fn fetch<'a>(
    client: &reqwest::Client,
    url: &str,
    token: &str,
    cancel: &'a AtomicBool,
) -> Option<reqwest::Result<HubResponse<'a>>> {
    send(client.get(url).bearer_auth(token), cancel)
}

/// Ask the hub for a file of the download `download`: whole, or from a byte on
/// if its ETag is still the one given. None once `cancel` is set.
pub(crate) fn fetch_part<'a>(
    client: &reqwest::Client,
    url: &str,
    token: &str,
    download: &str,
    from: Option<(u64, &str)>,
    cancel: &'a AtomicBool,
) -> Option<reqwest::Result<HubResponse<'a>>> {
    let mut request = client
        .get(url)
        .bearer_auth(token)
        .header("X-Lasterm-Download", download);
    if let Some((byte, etag)) = from {
        request = request
            .header(reqwest::header::RANGE, format!("bytes={byte}-"))
            .header(reqwest::header::IF_RANGE, etag);
    }
    send(request, cancel)
}

fn send(
    request: reqwest::RequestBuilder,
    cancel: &AtomicBool,
) -> Option<reqwest::Result<HubResponse<'_>>> {
    let answer = unless_cancelled(cancel, async { request.send().await })?;
    Some(answer.map(|response| HubResponse {
        response,
        left: VecDeque::new(),
        cancel,
    }))
}

/// Wait for `work` on the async runtime; None as soon as `cancel` is seen set.
fn unless_cancelled<T>(cancel: &AtomicBool, work: impl Future<Output = T>) -> Option<T> {
    tauri::async_runtime::block_on(async {
        let mut work = std::pin::pin!(work);
        loop {
            if cancel.load(Ordering::SeqCst) {
                return None;
            }
            if let Ok(done) = tokio::time::timeout(CANCEL_CHECK, &mut work).await {
                return Some(done);
            }
        }
    })
}

impl HubResponse<'_> {
    /// The bytes a 206 says it holds.
    pub fn content_range(&self) -> Option<&str> {
        self.response
            .headers()
            .get(reqwest::header::CONTENT_RANGE)
            .and_then(|value| value.to_str().ok())
    }
}

impl Read for HubResponse<'_> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        while self.left.is_empty() {
            match unless_cancelled(self.cancel, self.response.chunk()) {
                None => return Err(std::io::Error::other("cancelled")),
                Some(Err(error)) => return Err(std::io::Error::other(error)),
                Some(Ok(None)) => return Ok(0),
                Some(Ok(Some(chunk))) => self.left = chunk.to_vec().into(),
            }
        }
        self.left.read(buf)
    }
}

impl Source for HubResponse<'_> {
    fn status(&self) -> u16 {
        self.response.status().as_u16()
    }

    fn content_length(&self) -> Option<u64> {
        self.response.content_length()
    }

    fn etag(&self) -> Option<String> {
        self.response
            .headers()
            .get(reqwest::header::ETAG)
            .and_then(|value| value.to_str().ok())
            .map(str::to_string)
    }
}

/// One file to write.
pub(crate) struct FileJob {
    /// The folder the file goes in.
    pub dir: PathBuf,
    /// Its name there.
    pub name: String,
    /// The partial's name; a fresh one when None.
    pub partial: Option<String>,
    /// What the target was when the dialog returned, if anything was there.
    pub existing_at_dialog: Option<Identity>,
    /// Whether an answer that does not say its length is taken: a machine's logs
    /// (#1339), made as they are sent. It is whole once it ended normally.
    pub unknown_length: bool,
}

/// Write `source` to `job`'s target through its partial, telling `progress`
/// the bytes written at most every `PROGRESS_EVERY`, and stopping when
/// `cancel` is set.
pub(crate) fn write_file(
    job: &FileJob,
    mut source: impl Source,
    cancel: &AtomicBool,
    started: impl FnOnce(Option<String>, Option<u64>),
    mut progress: impl FnMut(u64, Option<u64>),
    ops: &dyn PlaceOps,
    locale: impl Fn() -> &'static str,
) -> Outcome {
    // A cancel that came while the request waited for its answer.
    if cancel.load(Ordering::SeqCst) {
        return Outcome::Cancelled;
    }
    let status = source.status();
    if status != 200 {
        let (code, message) = source.refusal();
        if cancel.load(Ordering::SeqCst) {
            return Outcome::Cancelled;
        }
        // The hub's own words when it gave them (spec W2).
        let error = message.unwrap_or_else(|| {
            let locale = locale();
            messages::DOWNLOAD_REFUSED.with(
                locale,
                code.as_deref()
                    .unwrap_or_else(|| messages::DOWNLOAD_NO_REASON.text(locale)),
            )
        });
        return Outcome::Failed { error, code };
    }
    let total = source.content_length();
    if total.is_none() && !job.unknown_length {
        return Outcome::Failed {
            error: messages::DOWNLOAD_MISSING_LENGTH.text(locale()).to_owned(),
            code: None,
        };
    }
    started(source.etag(), total);
    let partial_name = job
        .partial
        .clone()
        .unwrap_or_else(|| partial_name(&job.name, &random_hex()));
    let partial = long_path(&job.dir.join(&partial_name));
    let target = long_path(&job.dir.join(&job.name));
    let mut file = match create_partial(&partial) {
        Ok(file) => file,
        Err(error) => {
            return Outcome::Failed {
                error: messages::DOWNLOAD_CREATE_FAILED.with(locale(), error),
                code: None,
            }
        }
    };
    let fail = |error: String| {
        let _ = ops.remove(&partial);
        Outcome::Failed { error, code: None }
    };
    let mut written: u64 = 0;
    let mut told = Instant::now() - PROGRESS_EVERY;
    let mut buffer = vec![0u8; CHUNK_BYTES];
    loop {
        if cancel.load(Ordering::SeqCst) {
            drop(file);
            let _ = ops.remove(&partial);
            return Outcome::Cancelled;
        }
        let read = match source.read(&mut buffer) {
            Ok(0) => break,
            Ok(read) => read,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) if cancel.load(Ordering::SeqCst) => {
                drop(file);
                let _ = ops.remove(&partial);
                return Outcome::Cancelled;
            }
            Err(error) => return fail(messages::DOWNLOAD_STOPPED.with(locale(), error)),
        };
        if let Err(error) = file.write_all(&buffer[..read]) {
            return fail(messages::DOWNLOAD_WRITE_FAILED.with(locale(), error));
        }
        written += read as u64;
        if told.elapsed() >= PROGRESS_EVERY {
            told = Instant::now();
            progress(written, total);
        }
    }
    // Without a length, one cut before its end was a read error above.
    if let Some(total) = total.filter(|total| *total != written) {
        return fail(messages::DOWNLOAD_ENDED_EARLY.with_pair(locale(), written, total));
    }
    if let Err(error) = file.sync_all() {
        return fail(messages::DOWNLOAD_WRITE_FAILED.with(locale(), error));
    }
    drop(file);
    // The last chance to cancel: nothing is placed after it.
    if cancel.load(Ordering::SeqCst) {
        let _ = ops.remove(&partial);
        return Outcome::Cancelled;
    }
    place(
        &partial,
        &partial_name,
        &target,
        &job.name,
        job.existing_at_dialog,
        ops,
        locale(),
    )
}

#[expect(
    clippy::disallowed_methods,
    reason = "creates a partial download in a folder the person chose"
)]
fn create_partial(path: &Path) -> std::io::Result<File> {
    OpenOptions::new().write(true).create_new(true).open(path)
}

/// Whether `error` is a file another program holds, which a moment may free.
fn held_elsewhere(error: &std::io::Error) -> bool {
    matches!(
        error.kind(),
        std::io::ErrorKind::PermissionDenied | std::io::ErrorKind::ResourceBusy
    ) || matches!(error.raw_os_error(), Some(32 | 33)) // ERROR_SHARING_VIOLATION, ERROR_LOCK_VIOLATION
}

/// Run `operation`, retrying it while another program holds the file.
fn with_retries(
    ops: &dyn PlaceOps,
    mut operation: impl FnMut() -> std::io::Result<()>,
) -> std::io::Result<()> {
    let mut attempt = 1;
    loop {
        match operation() {
            Err(error) if held_elsewhere(&error) && attempt < PLACE_ATTEMPTS => {
                attempt += 1;
                ops.pause(PLACE_RETRY_PAUSE);
            }
            other => return other,
        }
    }
}

/// Put the whole partial under its name (Destruction rule of the spec).
fn place(
    partial: &Path,
    partial_name: &str,
    target: &Path,
    name: &str,
    existing_at_dialog: Option<Identity>,
    ops: &dyn PlaceOps,
    locale: &str,
) -> Outcome {
    let kept = |why: String| Outcome::Failed {
        error: messages::DOWNLOAD_KEPT_AS.with_pair(locale, why, partial_name),
        code: None,
    };
    let failed = |error| kept(messages::DOWNLOAD_PLACE_FAILED.with_pair(locale, name, error));
    let done = |removed: bool| Outcome::Done {
        final_name: name.to_string(),
        kept_partial: (!removed).then(|| partial_name.to_string()),
    };
    // What a name taken at placement is: something the dialog saw that is no
    // plain file, or something that appeared meanwhile.
    let taken = || match existing_at_dialog {
        Some(seen) if !seen.is_file => kept(messages::DOWNLOAD_NOT_PLAIN_FILE.with(locale, name)),
        Some(_) => kept(messages::DOWNLOAD_TARGET_CHANGED.with(locale, name)),
        None => kept(messages::DOWNLOAD_TARGET_APPEARED.with(locale, name)),
    };
    // The dialog asked about replacing it, and it is still that file.
    if let Some(agreed) = existing_at_dialog {
        if agreed.is_file && identity_of(target) == Some(agreed) {
            return match with_retries(ops, || ops.rename(partial, target)) {
                Ok(()) => done(true),
                Err(error) => failed(error),
            };
        }
    }
    match with_retries(ops, || ops.hard_link(partial, target)) {
        Ok(()) => done(with_retries(ops, || ops.remove(partial)).is_ok()),
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => taken(),
        Err(error) if link_unsupported(&error) => {
            match with_retries(ops, || ops.copy_new(partial, target)) {
                Ok(()) => done(with_retries(ops, || ops.remove(partial)).is_ok()),
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => taken(),
                Err(error) => failed(error),
            }
        }
        Err(error) => failed(error),
    }
}

/// `name` with ` (2)`, ` (3)`… before its extension, the stem cut so the whole
/// fits `MAX_NAME_BYTES`: the page's `withSuffix`. A folder has no extension.
pub(crate) fn with_suffix(name: &str, number: u32, folder: bool) -> String {
    let suffix = format!(" ({number})");
    let dot = name.rfind('.').filter(|dot| *dot > 0 && !folder);
    let (stem, extension) = name.split_at(dot.unwrap_or(name.len()));
    let room = MAX_NAME_BYTES.saturating_sub(suffix.len() + extension.len());
    if room == 0 {
        let stem = cut_to_bytes(name, MAX_NAME_BYTES - suffix.len());
        return format!("{stem}{suffix}");
    }
    format!("{}{suffix}{extension}", cut_to_bytes(stem, room))
}

/// An item of a download that is about to take its name.
pub(crate) struct Placement<'a> {
    /// The folder it goes in.
    pub dir: &'a Path,
    /// Its name in the plan.
    pub name: &'a str,
    pub answer: Option<Answer>,
    /// The one file `Answer::Replace` covers.
    pub agreed: Option<Known>,
    /// Whether another item of the plan has a name.
    pub plan_has: &'a dyn Fn(&str) -> bool,
}

/// What a placement came to.
#[derive(Debug)]
pub(crate) enum Settled {
    Saved {
        name: String,
        /// The partial's name is still there, for the same file.
        partial_left: bool,
    },
    /// The name is taken by what no answer covers: this file, or for None
    /// something that is never replaced.
    Asks(Option<Known>),
    Skips,
    Failed(std::io::Error),
    /// `placing` refused: the disk was not touched.
    Refused(std::io::Error),
}

/// Give the whole file `partial` its name, in one step, `placing` hearing each
/// name before it is taken. The target is looked at again before every try, and
/// replaced only while it is the very file agreed to; any other name is taken by
/// a step that refuses a taken one.
pub(crate) fn settle_file(
    disk: &dyn Disk,
    to_place: &Placement,
    partial: &Path,
    placing: &mut dyn FnMut(&str) -> std::io::Result<()>,
) -> Settled {
    let mut number = 1;
    let mut attempt = 1;
    loop {
        let name = match free_name(to_place, &mut number, false) {
            Some(name) => name,
            None => return Settled::Asks(None),
        };
        let target = long_path(&to_place.dir.join(&name));
        let seen = match disk.look(&target) {
            Ok(seen) => seen,
            Err(error) => return Settled::Failed(error),
        };
        let replaces = match (seen, to_place.answer) {
            (Seen::Nothing, _) => false,
            (Seen::File(Some(known)), Some(Answer::Replace)) if to_place.agreed == Some(known) => {
                true
            }
            (_, Some(Answer::KeepBoth)) => {
                number += 1;
                continue;
            }
            (_, Some(Answer::Skip)) => return Settled::Skips,
            (Seen::File(known), _) => return Settled::Asks(known),
            (Seen::Folder | Seen::Other, _) => return Settled::Asks(None),
        };
        // At each try: a cancel may have come during the pause.
        if let Err(error) = placing(&name) {
            return Settled::Refused(error);
        }
        // Recording that took time: only the very file agreed to is replaced.
        if replaces
            && !matches!(disk.look(&target), Ok(Seen::File(Some(known)))
                if to_place.agreed == Some(known))
        {
            continue;
        }
        let taken = if replaces {
            disk.replace(partial, &target).map(|()| false)
        } else {
            take_or_link(disk, partial, &target)
        };
        match taken {
            Ok(partial_left) => return Settled::Saved { name, partial_left },
            // Held by another program, or taken since the look above.
            Err(error)
                if attempt < PLACE_ATTEMPTS
                    && (held_elsewhere(&error) || (name_taken(&error) && !replaces)) =>
            {
                attempt += 1;
                disk.pause(PLACE_RETRY_PAUSE);
            }
            Err(error) => return Settled::Failed(error),
        }
    }
}

/// Create a folder of the plan, or go into the one that is there. `taken` is
/// the name it was about to take when the app ended, if it was.
pub(crate) fn settle_folder(
    disk: &dyn Disk,
    to_place: &Placement,
    taken: Option<&str>,
    placing: &mut dyn FnMut(&str) -> std::io::Result<()>,
) -> Settled {
    let saved = |name: String| Settled::Saved {
        name,
        partial_left: false,
    };
    if let Some(name) = taken {
        if matches!(
            disk.look(&long_path(&to_place.dir.join(name))),
            Ok(Seen::Folder)
        ) {
            return saved(name.to_string());
        }
    }
    let mut number = 1;
    let mut attempt = 1;
    loop {
        let Some(name) = free_name(to_place, &mut number, true) else {
            return Settled::Asks(None);
        };
        let target = long_path(&to_place.dir.join(&name));
        match (disk.look(&target), to_place.answer) {
            (Err(error), _) => return Settled::Failed(error),
            (Ok(Seen::Nothing), _) => {}
            (Ok(Seen::Folder), _) if number == 1 => return saved(name),
            (Ok(_), Some(Answer::KeepBoth)) => {
                number += 1;
                continue;
            }
            (Ok(_), Some(Answer::Skip)) => return Settled::Skips,
            (Ok(_), _) => return Settled::Asks(None),
        }
        if let Err(error) = placing(&name) {
            return Settled::Refused(error);
        }
        match disk.create_folder(&target) {
            Ok(()) => return saved(name),
            Err(error) if attempt < PLACE_ATTEMPTS && name_taken(&error) => attempt += 1,
            Err(error) => return Settled::Failed(error),
        }
    }
}

/// The name numbered `number`, or the first after it that no other item of the plan has.
fn free_name(to_place: &Placement, number: &mut u32, folder: bool) -> Option<String> {
    if *number == 1 {
        return Some(to_place.name.to_string());
    }
    loop {
        let name = with_suffix(to_place.name, *number, folder);
        if !(to_place.plan_has)(&name) {
            return Some(name);
        }
        *number = number.checked_add(1)?;
    }
}

/// Take a free name for `partial`: by a rename that refuses a taken one, or
/// where the file system has none, by a hard link, which refuses it too. True
/// when the partial's own name could not be removed after a link.
fn take_or_link(disk: &dyn Disk, partial: &Path, target: &Path) -> std::io::Result<bool> {
    match disk.take_name(partial, target) {
        Ok(()) => Ok(false),
        Err(error) if step_unsupported(&error) => {
            disk.link(partial, target)?;
            Ok(disk.remove(partial).is_err())
        }
        Err(error) => Err(error),
    }
}

/// Whether what is under a partial's name is the very file the app created
/// there: its id, or before that was recorded, an empty file.
pub(crate) fn is_the_partial(seen: Known, id: Option<FileId>) -> bool {
    match id {
        Some(id) => seen.id == id,
        None => seen.size == 0,
    }
}

/// Whether a hard link failed because the file system has none (FAT, exFAT).
fn link_unsupported(error: &std::io::Error) -> bool {
    error.kind() == std::io::ErrorKind::Unsupported || matches!(error.raw_os_error(), Some(1 | 50))
    // ERROR_INVALID_FUNCTION, ERROR_NOT_SUPPORTED
}

/// A running download, as the shell holds it.
pub(crate) struct Running {
    pub cancel: Arc<AtomicBool>,
}

/// The download client: the hub's pinned TLS, no total time limit, a 60 s limit on each wait for bytes.
pub(crate) fn download_client(
    config: rustls::ClientConfig,
    redirects: reqwest::redirect::Policy,
    idle: Duration,
) -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .no_proxy()
        // For the answer, then for each read of the body: a steady download
        // never meets it.
        .read_timeout(idle)
        .connect_timeout(CONNECT_LIMIT)
        .redirect(redirects)
        .use_preconfigured_tls(config)
        .build()
        .map_err(|error| format!("failed to build the download client: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    fn write_file(
        job: &FileJob,
        source: impl Source,
        cancel: &AtomicBool,
        started: impl FnOnce(Option<String>, Option<u64>),
        progress: impl FnMut(u64, Option<u64>),
        ops: &dyn PlaceOps,
    ) -> Outcome {
        super::write_file(job, source, cancel, started, progress, ops, || {
            messages::ENGLISH
        })
    }

    struct Bytes {
        status: u16,
        length: Option<u64>,
        body: std::io::Cursor<Vec<u8>>,
    }

    impl Read for Bytes {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            self.body.read(buf)
        }
    }

    impl Source for Bytes {
        fn status(&self) -> u16 {
            self.status
        }
        fn content_length(&self) -> Option<u64> {
            self.length
        }
    }

    fn ok(body: &[u8]) -> Bytes {
        Bytes {
            status: 200,
            length: Some(body.len() as u64),
            body: std::io::Cursor::new(body.to_vec()),
        }
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("lasterm-840-{tag}-{}", random_hex()));
        #[expect(clippy::disallowed_methods, reason = "a test's own folder")]
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn entries(dir: &Path) -> Vec<String> {
        #[expect(clippy::disallowed_methods, reason = "a test's own folder")]
        let mut names: Vec<String> = std::fs::read_dir(dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    #[expect(clippy::disallowed_methods, reason = "a test's own folder")]
    fn read(path: &Path) -> Vec<u8> {
        std::fs::read(path).unwrap()
    }

    #[expect(clippy::disallowed_methods, reason = "a test's own folder")]
    fn write(path: &Path, bytes: &[u8]) {
        std::fs::write(path, bytes).unwrap();
    }

    fn job(dir: &Path, name: &str) -> FileJob {
        FileJob {
            dir: dir.to_path_buf(),
            name: name.to_string(),
            partial: None,
            existing_at_dialog: identity_of(&dir.join(name)),
            unknown_length: false,
        }
    }

    /// The real file system, with a hook that runs before each placement step and can fail it.
    struct HookedOps {
        before_link: Mutex<Option<Box<dyn FnMut() + Send>>>,
        link_error: Option<std::io::ErrorKind>,
        link_raw: Option<i32>,
        copy_fails: bool,
        rename_raw: Option<i32>,
        attempts: Mutex<u32>,
        pauses: Mutex<Vec<Duration>>,
    }

    impl HookedOps {
        fn new() -> Self {
            Self {
                before_link: Mutex::new(None),
                link_error: None,
                link_raw: None,
                copy_fails: false,
                rename_raw: None,
                attempts: Mutex::new(0),
                pauses: Mutex::new(Vec::new()),
            }
        }
    }

    impl PlaceOps for HookedOps {
        fn hard_link(&self, from: &Path, to: &Path) -> std::io::Result<()> {
            if let Some(hook) = self.before_link.lock().unwrap().as_mut() {
                hook();
            }
            if let Some(raw) = self.link_raw {
                return Err(std::io::Error::from_raw_os_error(raw));
            }
            if let Some(kind) = self.link_error {
                return Err(std::io::Error::from(kind));
            }
            RealOps.hard_link(from, to)
        }
        fn rename(&self, from: &Path, to: &Path) -> std::io::Result<()> {
            *self.attempts.lock().unwrap() += 1;
            if let Some(raw) = self.rename_raw {
                return Err(std::io::Error::from_raw_os_error(raw));
            }
            RealOps.rename(from, to)
        }
        fn copy_new(&self, from: &Path, to: &Path) -> std::io::Result<()> {
            if self.copy_fails {
                // The real copy, from a source that fails after its first bytes.
                struct FailsMidway(usize);
                impl Read for FailsMidway {
                    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                        if self.0 == 0 {
                            return Err(std::io::Error::other("the disk went away"));
                        }
                        let n = buf.len().min(self.0);
                        buf[..n].fill(7);
                        self.0 -= n;
                        Ok(n)
                    }
                }
                let _ = from;
                return copy_into_new(&mut FailsMidway(4), to);
            }
            RealOps.copy_new(from, to)
        }
        fn remove(&self, path: &Path) -> std::io::Result<()> {
            RealOps.remove(path)
        }
        fn pause(&self, duration: Duration) {
            self.pauses.lock().unwrap().push(duration);
        }
    }

    #[test]
    fn download_writes_through_partial() {
        let dir = temp_dir("write");
        let body = vec![7u8; 600_000];
        let mut seen = Vec::new();
        let outcome = write_file(
            &job(&dir, "report.pdf"),
            ok(&body),
            &AtomicBool::new(false),
            |_, _| {},
            |written, total| seen.push((written, total)),
            &RealOps,
        );
        assert_eq!(
            outcome,
            Outcome::Done {
                final_name: "report.pdf".into(),
                kept_partial: None,
            }
        );
        assert_eq!(read(&dir.join("report.pdf")), body);
        assert_eq!(entries(&dir), vec!["report.pdf"], "no partial is left");
        // Told when the first chunk is written; the end is the ended event's.
        assert_eq!(seen.len(), 1);
    }

    #[test]
    fn download_progress_is_throttled() {
        let dir = temp_dir("throttle");
        let body = vec![1u8; 4 * 1024 * 1024];
        let mut seen = 0;
        write_file(
            &job(&dir, "big.bin"),
            ok(&body),
            &AtomicBool::new(false),
            |_, _| {},
            |_, _| seen += 1,
            &RealOps,
        );
        // Sixteen chunks written well within 250 ms: the first and the last are told.
        assert!(seen <= 3, "told {seen} times");
    }

    /// Bytes that set `cancel` once their first chunk was read.
    struct CancelAfterFirst<'a> {
        inner: Bytes,
        cancel: &'a AtomicBool,
        reads: &'a std::cell::Cell<usize>,
    }

    impl Read for CancelAfterFirst<'_> {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            let end = buf.len().min(1000);
            let read = self.inner.read(&mut buf[..end])?;
            self.reads.set(self.reads.get() + 1);
            self.cancel.store(true, Ordering::SeqCst);
            Ok(read)
        }
    }

    impl Source for CancelAfterFirst<'_> {
        fn status(&self) -> u16 {
            200
        }
        fn content_length(&self) -> Option<u64> {
            self.inner.length
        }
    }

    #[test]
    fn download_cancel_mid_stream_removes_partial() {
        let dir = temp_dir("cancel-mid");
        let cancel = AtomicBool::new(false);
        let reads = std::cell::Cell::new(0);
        let source = CancelAfterFirst {
            inner: ok(&vec![5u8; 100_000]),
            cancel: &cancel,
            reads: &reads,
        };
        let outcome = write_file(
            &job(&dir, "f.bin"),
            source,
            &cancel,
            |_, _| {},
            |_, _| {},
            &RealOps,
        );
        assert_eq!(outcome, Outcome::Cancelled);
        // Stopped at the next chunk, not after reading the rest.
        assert_eq!(reads.get(), 1);
        assert!(
            entries(&dir).is_empty(),
            "nothing left: {:?}",
            entries(&dir)
        );
    }

    /// Bytes that set `cancel` when they end.
    struct CancelAtEnd<'a> {
        inner: Bytes,
        cancel: &'a AtomicBool,
    }

    impl Read for CancelAtEnd<'_> {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            let read = self.inner.read(buf)?;
            if read == 0 {
                self.cancel.store(true, Ordering::SeqCst);
            }
            Ok(read)
        }
    }

    impl Source for CancelAtEnd<'_> {
        fn status(&self) -> u16 {
            self.inner.status
        }
        fn content_length(&self) -> Option<u64> {
            self.inner.length
        }
    }

    #[test]
    fn a_cancel_while_a_refusal_is_read_is_a_cancel() {
        let dir = temp_dir("cancel-refusal");
        let cancel = AtomicBool::new(false);
        let source = CancelAtEnd {
            inner: Bytes {
                status: 409,
                ..ok(br#"{"error":{"code":"NO_LOGS","message":"x"}}"#)
            },
            cancel: &cancel,
        };
        let outcome = write_file(
            &job(&dir, "logs.zip"),
            source,
            &cancel,
            |_, _| {},
            |_, _| {},
            &RealOps,
        );
        assert_eq!(outcome, Outcome::Cancelled);
    }

    #[test]
    fn download_cancel_after_the_last_byte_places_nothing() {
        let dir = temp_dir("cancel-end");
        let cancel = AtomicBool::new(false);
        let source = CancelAtEnd {
            inner: ok(b"whole"),
            cancel: &cancel,
        };
        let outcome = write_file(
            &job(&dir, "f.bin"),
            source,
            &cancel,
            |_, _| {},
            |_, _| {},
            &RealOps,
        );
        assert_eq!(outcome, Outcome::Cancelled);
        assert!(
            entries(&dir).is_empty(),
            "nothing placed: {:?}",
            entries(&dir)
        );
    }

    #[test]
    fn download_tells_its_start_once() {
        let dir = temp_dir("started");
        let mut seen = Vec::new();
        write_file(
            &job(&dir, "f.bin"),
            ok(b"abc"),
            &AtomicBool::new(false),
            |etag, total| seen.push((etag, total)),
            |_, _| {},
            &RealOps,
        );
        assert_eq!(seen, vec![(None, Some(3))]);
    }

    #[test]
    fn download_over_a_name_that_is_no_plain_file() {
        // The dialog saw a folder under that name: nothing replaced, said as it is.
        let dir = temp_dir("not-plain");
        #[expect(clippy::disallowed_methods, reason = "a test's own folder")]
        std::fs::create_dir(dir.join("f.txt")).unwrap();
        let outcome = write_file(
            &job(&dir, "f.txt"),
            ok(b"data"),
            &AtomicBool::new(false),
            |_, _| {},
            |_, _| {},
            &RealOps,
        );
        assert!(
            matches!(&outcome, Outcome::Failed { error, .. } if error.contains("is not a plain file")),
            "{outcome:?}"
        );
    }

    #[test]
    fn download_cancel_removes_partial() {
        let dir = temp_dir("cancel");
        let cancel = AtomicBool::new(true);
        let outcome = write_file(
            &job(&dir, "f.bin"),
            ok(b"abc"),
            &cancel,
            |_, _| {},
            |_, _| {},
            &RealOps,
        );
        assert_eq!(outcome, Outcome::Cancelled);
        assert!(
            entries(&dir).is_empty(),
            "nothing left: {:?}",
            entries(&dir)
        );
    }

    #[test]
    fn localized_native_download_short_body_fails() {
        let dir = temp_dir("short");
        let source = Bytes {
            status: 200,
            length: Some(10),
            body: std::io::Cursor::new(b"12345".to_vec()),
        };
        let outcome = super::write_file(
            &job(&dir, "f.bin"),
            source,
            &AtomicBool::new(false),
            |_, _| {},
            |_, _| {},
            &RealOps,
            || "fr",
        );
        assert_eq!(
            outcome,
            Outcome::Failed {
                error: "Le téléchargement s’est interrompu : 5 octets reçus sur 10".into(),
                code: None,
            }
        );
        assert!(entries(&dir).is_empty());
    }

    #[test]
    fn localized_native_download_refuses_error_status() {
        let dir = temp_dir("refused");
        let route = br#"{"error":{"code":"NOT_FOUND","message":"The file is not there"}}"#;
        let source = Bytes {
            status: 404,
            length: Some(route.len() as u64),
            body: std::io::Cursor::new(route.to_vec()),
        };
        let outcome = super::write_file(
            &job(&dir, "f.bin"),
            source,
            &AtomicBool::new(false),
            |_, _| {},
            |_, _| {},
            &RealOps,
            || "fr",
        );
        assert!(
            matches!(&outcome, Outcome::Failed { code: Some(code), error } if code == "NOT_FOUND" && error == "The file is not there"),
            "{outcome:?}"
        );
        let hook = br#"{"error":"UNAUTHORIZED","message":"x"}"#;
        let source = Bytes {
            status: 401,
            length: Some(hook.len() as u64),
            body: std::io::Cursor::new(hook.to_vec()),
        };
        let outcome = super::write_file(
            &job(&dir, "f.bin"),
            source,
            &AtomicBool::new(false),
            |_, _| {},
            |_, _| {},
            &RealOps,
            || "ja",
        );
        assert!(
            matches!(&outcome, Outcome::Failed { code: Some(code), error } if code == "UNAUTHORIZED" && error == "ハブがダウンロードを拒否しました（UNAUTHORIZED）"),
            "{outcome:?}"
        );
        assert!(entries(&dir).is_empty(), "nothing written");
    }

    #[test]
    fn download_replaces_only_what_the_dialog_agreed_to() {
        let dir = temp_dir("replace");
        write(&dir.join("f.txt"), b"old");
        let agreed = job(&dir, "f.txt");
        assert!(agreed.existing_at_dialog.is_some());
        let outcome = write_file(
            &agreed,
            ok(b"new"),
            &AtomicBool::new(false),
            |_, _| {},
            |_, _| {},
            &RealOps,
        );
        assert!(matches!(outcome, Outcome::Done { .. }), "{outcome:?}");
        assert_eq!(read(&dir.join("f.txt")), b"new");
        assert_eq!(entries(&dir), vec!["f.txt"]);
    }

    #[test]
    fn download_does_not_replace_a_file_that_appeared() {
        // Nothing there at dialog time; a file appears before placement.
        let dir = temp_dir("appeared");
        let ops = HookedOps::new();
        let target = dir.join("f.txt");
        *ops.before_link.lock().unwrap() = Some(Box::new(move || write(&target, b"theirs")));
        let outcome = write_file(
            &job(&dir, "f.txt"),
            ok(b"mine"),
            &AtomicBool::new(false),
            |_, _| {},
            |_, _| {},
            &ops,
        );
        assert!(
            matches!(&outcome, Outcome::Failed { error, .. } if error.contains("appeared meanwhile") && error.contains("kept as")),
            "{outcome:?}"
        );
        assert_eq!(read(&dir.join("f.txt")), b"theirs");
        assert_eq!(entries(&dir).len(), 2, "the partial is kept");

        // There at dialog time, then changed before placement: not the agreed file.
        let dir = temp_dir("changed");
        write(&dir.join("f.txt"), b"old");
        let agreed = job(&dir, "f.txt");
        write(&dir.join("f.txt"), b"changed!");
        let outcome = write_file(
            &agreed,
            ok(b"mine"),
            &AtomicBool::new(false),
            |_, _| {},
            |_, _| {},
            &RealOps,
        );
        assert!(
            matches!(&outcome, Outcome::Failed { error, .. } if error.contains("changed after the save dialog")),
            "{outcome:?}"
        );
        assert_eq!(read(&dir.join("f.txt")), b"changed!");

        // Edited in place at the same size: only its time tells, and it is not the agreed file.
        let dir = temp_dir("edited");
        write(&dir.join("f.txt"), b"old");
        let agreed = job(&dir, "f.txt");
        write(&dir.join("f.txt"), b"new");
        #[expect(
            clippy::disallowed_methods,
            reason = "a test file in a temporary folder, never a protected file"
        )]
        let edited = std::fs::File::options()
            .write(true)
            .open(dir.join("f.txt"))
            .unwrap();
        edited
            .set_modified(SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000))
            .unwrap();
        drop(edited);
        let outcome = write_file(
            &agreed,
            ok(b"mine"),
            &AtomicBool::new(false),
            |_, _| {},
            |_, _| {},
            &RealOps,
        );
        assert!(
            matches!(&outcome, Outcome::Failed { error, .. } if error.contains("changed after the save dialog")),
            "{outcome:?}"
        );
        assert_eq!(read(&dir.join("f.txt")), b"new");
    }

    #[test]
    fn download_places_by_copy_without_hard_links() {
        let dir = temp_dir("copy");
        let mut ops = HookedOps::new();
        ops.link_error = Some(std::io::ErrorKind::Unsupported);
        let outcome = write_file(
            &job(&dir, "f.txt"),
            ok(b"data"),
            &AtomicBool::new(false),
            |_, _| {},
            |_, _| {},
            &ops,
        );
        assert!(matches!(outcome, Outcome::Done { .. }), "{outcome:?}");
        assert_eq!(read(&dir.join("f.txt")), b"data");
        assert_eq!(entries(&dir), vec!["f.txt"]);

        let dir = temp_dir("copy-fails");
        let mut ops = HookedOps::new();
        ops.link_error = Some(std::io::ErrorKind::Unsupported);
        ops.copy_fails = true;
        let outcome = write_file(
            &job(&dir, "f.txt"),
            ok(b"data"),
            &AtomicBool::new(false),
            |_, _| {},
            |_, _| {},
            &ops,
        );
        assert!(
            matches!(&outcome, Outcome::Failed { error, .. } if error.contains("kept as")),
            "{outcome:?}"
        );
        let left = entries(&dir);
        assert_eq!(left.len(), 1, "only the partial: {left:?}");
        assert!(left[0].ends_with(".lasterm-download"));
    }

    #[test]
    fn placement_retries_a_held_file_three_times() {
        let dir = temp_dir("held");
        write(&dir.join("f.txt"), b"old");
        let agreed = job(&dir, "f.txt");
        let mut ops = HookedOps::new();
        ops.rename_raw = Some(32); // ERROR_SHARING_VIOLATION
        let outcome = write_file(
            &agreed,
            ok(b"new"),
            &AtomicBool::new(false),
            |_, _| {},
            |_, _| {},
            &ops,
        );
        assert!(
            matches!(&outcome, Outcome::Failed { error, .. } if error.contains("kept as")),
            "{outcome:?}"
        );
        assert_eq!(*ops.attempts.lock().unwrap(), 3);
        assert_eq!(*ops.pauses.lock().unwrap(), vec![PLACE_RETRY_PAUSE; 2]);
        assert_eq!(read(&dir.join("f.txt")), b"old");
        // The partial the outcome names is kept, whole.
        let left = entries(&dir);
        assert_eq!(left.len(), 2, "{left:?}");
        let partial = left
            .iter()
            .find(|name| name.ends_with(".lasterm-download"))
            .expect("the partial is kept");
        assert_eq!(read(&dir.join(partial)), b"new");
    }

    /// A one-request HTTP server that sends `total` bytes in `pieces`, `gap` apart.
    fn trickling_server(total: usize, pieces: usize, gap: Duration) -> String {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let mut request = [0u8; 4096];
            let _ = socket.read(&mut request);
            let head = format!(
                "HTTP/1.1 200 OK
Content-Length: {total}
Connection: close

"
            );
            socket.write_all(head.as_bytes()).unwrap();
            let piece = vec![9u8; total / pieces];
            for _ in 0..pieces {
                std::thread::sleep(gap);
                if socket.write_all(&piece).is_err() {
                    return;
                }
            }
        });
        format!("http://{address}/api/channels/01K840CHAN0000000000000001/files/content?path=x")
    }

    fn plain_client(idle: Duration) -> reqwest::Client {
        let config = rustls::ClientConfig::builder()
            .with_root_certificates(rustls::RootCertStore::empty())
            .with_no_client_auth();
        download_client(config, reqwest::redirect::Policy::none(), idle).unwrap()
    }

    /// `url` fetched and written as the shell does it.
    fn download(
        job: &FileJob,
        url: &str,
        idle: Duration,
        cancel: &AtomicBool,
        progress: impl FnMut(u64, Option<u64>),
    ) -> Outcome {
        match fetch(&plain_client(idle), url, "token", cancel) {
            None => Outcome::Cancelled,
            Some(Ok(response)) => write_file(job, response, cancel, |_, _| {}, progress, &RealOps),
            Some(Err(error)) => Outcome::Failed {
                error: error.to_string(),
                code: None,
            },
        }
    }

    /// A one-request HTTP server that sends `answer`, then closes; or, with
    /// `events`, tells it when the request came, then once the client closed.
    fn answering_server(
        answer: Vec<u8>,
        events: Option<std::sync::mpsc::Sender<&'static str>>,
    ) -> String {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let mut request = [0u8; 4096];
            let _ = socket.read(&mut request);
            socket.write_all(&answer).unwrap();
            if let Some(events) = events {
                let _ = events.send("asked");
                while matches!(socket.read(&mut request), Ok(read) if read > 0) {}
                let _ = events.send("closed");
            }
        });
        format!("http://{address}/api/logs/machines/01K1339HOST000000000000001/content")
    }

    const CHUNKED: &str = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n";

    #[test]
    fn a_response_without_a_length_is_kept_only_when_it_ended_normally() {
        // The shortest ZIP that opens: one that holds nothing.
        let zip = format!("PK\x05\x06{}", "\0".repeat(18));
        // Every byte of the archive, and the connection closed before the last chunk.
        let cut = format!("{CHUNKED}4\r\n{}\r\n12\r\n{}\r\n", &zip[..4], &zip[4..]);
        let whole = format!("{cut}0\r\n\r\n");
        let run = |answer: &str, unknown_length: bool, stays: bool| {
            let dir = temp_dir("chunked");
            let job = FileJob {
                unknown_length,
                ..job(&dir, "logs.zip")
            };
            let events = stays.then(|| std::sync::mpsc::channel().0);
            let url = answering_server(answer.as_bytes().to_vec(), events);
            let never = AtomicBool::new(false);
            let outcome = download(&job, &url, IDLE_LIMIT, &never, |_, _| {});
            (outcome, dir)
        };

        let (outcome, dir) = run(&whole, true, true);
        assert!(matches!(outcome, Outcome::Done { .. }), "{outcome:?}");
        assert_eq!(read(&dir.join("logs.zip")), zip.as_bytes());
        assert_eq!(entries(&dir), vec!["logs.zip"]);

        let (outcome, dir) = run(&cut, true, false);
        assert!(
            matches!(&outcome, Outcome::Failed { error, code: None } if error.starts_with("The download stopped: ")),
            "{outcome:?}"
        );
        assert!(entries(&dir).is_empty(), "{:?}", entries(&dir));

        // A file's answer says its length, or is refused.
        let (outcome, dir) = run(&whole, false, true);
        assert_eq!(
            outcome,
            Outcome::Failed {
                error: "The hub did not say how long the file is".into(),
                code: None,
            }
        );
        assert!(entries(&dir).is_empty(), "{:?}", entries(&dir));
    }

    #[test]
    fn a_cancel_ends_a_wait_for_the_hub_and_its_connection() {
        // Nothing yet, then a first piece and nothing more: far from the idle limit.
        for answer in ["", &format!("{CHUNKED}3\r\nPK1\r\n")] {
            let dir = temp_dir("cancel-wait");
            let (tell, events) = std::sync::mpsc::channel();
            let url = answering_server(answer.as_bytes().to_vec(), Some(tell));
            let cancel = AtomicBool::new(false);
            let job = FileJob {
                unknown_length: true,
                ..job(&dir, "logs.zip")
            };
            let (wrote, written) = std::sync::mpsc::channel();
            let outcome = std::thread::scope(|scope| {
                let (job, url, cancel) = (&job, &url, &cancel);
                let download = scope.spawn(move || {
                    download(job, url, IDLE_LIMIT, cancel, move |bytes, _| {
                        let _ = wrote.send(bytes);
                    })
                });
                assert_eq!(events.recv(), Ok("asked"));
                if !answer.is_empty() {
                    // The first piece is written: only the wait for the next one is left.
                    assert_eq!(written.recv(), Ok(3));
                }
                cancel.store(true, Ordering::SeqCst);
                // Long before the idle limit, which would close it too.
                assert_eq!(events.recv_timeout(IDLE_LIMIT / 2), Ok("closed"));
                download.join().unwrap()
            });
            assert_eq!(outcome, Outcome::Cancelled);
            assert!(entries(&dir).is_empty(), "{:?}", entries(&dir));
        }
    }

    #[test]
    fn download_has_no_total_timeout() {
        // Four pieces 400 ms apart: 1.6 s in all, past a 1 s limit on each wait.
        let dir = temp_dir("steady");
        let url = trickling_server(4000, 4, Duration::from_millis(400));
        let outcome = download(
            &job(&dir, "f.bin"),
            &url,
            Duration::from_secs(1),
            &AtomicBool::new(false),
            |_, _| {},
        );
        assert!(matches!(outcome, Outcome::Done { .. }), "{outcome:?}");

        // One piece after 1.5 s of silence: the wait for bytes gives up.
        let dir = temp_dir("idle");
        let url = trickling_server(4000, 1, Duration::from_millis(1500));
        let outcome = download(
            &job(&dir, "f.bin"),
            &url,
            Duration::from_secs(1),
            &AtomicBool::new(false),
            |_, _| {},
        );
        assert!(matches!(outcome, Outcome::Failed { .. }), "{outcome:?}");
        assert!(entries(&dir).is_empty(), "the partial went");
    }

    #[test]
    fn partial_name_fits_255_bytes() {
        let long = "é".repeat(200); // 400 bytes
        let name = partial_name(&long, "0123456789abcdef");
        assert!(name.len() <= MAX_NAME_BYTES, "{} bytes", name.len());
        assert!(name.starts_with(".é"));
        assert!(name.ends_with(".0123456789abcdef.lasterm-download"));
        let dir = temp_dir("long-name");
        let ascii = "a".repeat(255);
        let outcome = write_file(
            &job(&dir, &ascii),
            ok(b"x"),
            &AtomicBool::new(false),
            |_, _| {},
            |_, _| {},
            &RealOps,
        );
        assert!(matches!(outcome, Outcome::Done { .. }), "{outcome:?}");
    }

    // ── The engine's placements, through the engine (#840) ──────────────────

    use crate::download_disk::FileId;
    use crate::download_engine::tests::{denied, Act, Bench, Op, Reply, Stopped, When};
    use crate::download_engine::{Order, Status};

    /// `a` is asked about and kept; its bytes and the partial's stay, and Keep
    /// both then places the partial without asking the hub.
    fn asked_then_kept_both(bench: &Bench, id: &str, there: &[u8], theirs: &[u8]) {
        bench.until_status(id, Status::Asking);
        assert_eq!(bench.items(id), ["asking"]);
        assert_eq!(bench.read("a").unwrap(), there);
        // One the app left when it was killed goes once this one is settled.
        bench.until("one partial", |bench| bench.partials().len() == 1);
        assert_eq!(bench.read(&bench.partials()[0]).unwrap(), theirs);
        bench.hub.forget();
        bench.answer(id, &[0], Answer::KeepBoth);
        bench.until_status(id, Status::Ended);
        assert_eq!(bench.hub.asked(), [""; 0]);
        assert_eq!(bench.tree(), ["a", "a (2)"]);
        assert_eq!(bench.read("a").unwrap(), there);
        assert_eq!(bench.read("a (2)").unwrap(), theirs);
    }

    /// `a` on the host, its answer held until `release`.
    fn held(theirs: &[u8]) -> Bench {
        let bench = Bench::new();
        bench.host_file("a", theirs, "ms1");
        bench.hub.reply("a", [Reply::Hold(1)]);
        bench
    }

    #[test]
    fn engine_asks_about_a_file_that_appeared() {
        for answer in [None, Some(Answer::Replace)] {
            let bench = held(b"theirs");
            let id = bench.start_counted(&["a"], answer);
            bench.until("the request", |bench| bench.hub.open() == ["a"]);
            bench.write("a", b"appeared");
            bench.hub.release("a");
            asked_then_kept_both(&bench, &id, b"appeared", b"theirs");
        }
    }

    #[test]
    #[expect(clippy::disallowed_methods, reason = "a test's own folder")]
    fn engine_asks_about_a_file_that_changed() {
        // The second one keeps its size: only its time says so.
        for edited in [b"mine, edited".as_slice(), b"MINE"] {
            let bench = held(b"theirs");
            bench.write("a", b"mine");
            let id = bench.start_counted(&["a"], Some(Answer::Replace));
            bench.until("the request", |bench| bench.hub.open() == ["a"]);
            bench.write("a", edited);
            let file = std::fs::OpenOptions::new()
                .write(true)
                .open(bench.dest.join("a"))
                .unwrap();
            file.set_modified(std::time::SystemTime::now() + Duration::from_secs(10))
                .unwrap();
            drop(file);
            bench.hub.release("a");
            asked_then_kept_both(&bench, &id, edited, b"theirs");
        }
    }

    /// Two files that differ by an id a double rounds to one number (#1344), the
    /// first one's read back from the record.
    #[test]
    fn engine_tells_two_files_of_the_same_size_and_time_apart() {
        let id_of = |file| FileId { volume: 42, file };
        let mut bench = held(b"theirs");
        bench.write("a", b"mine");
        *bench.disk.ids.lock().unwrap() = Some(id_of(10_977_524_102_549_848));
        let id = bench.start_counted(&["a"], Some(Answer::Replace));
        bench.until("the request", |bench| bench.hub.open() == ["a"]);
        bench.restart();
        // Same bytes, size and time: only its id says it is another one.
        *bench.disk.ids.lock().unwrap() = Some(id_of(10_977_524_102_549_849));
        bench.order(&id, Order::Resume);
        asked_then_kept_both(&bench, &id, b"mine", b"theirs");

        // And the same one is replaced.
        let mut bench = held(b"theirs");
        bench.write("a", b"mine");
        *bench.disk.ids.lock().unwrap() = Some(id_of(10_977_524_102_549_849));
        let id = bench.start_counted(&["a"], Some(Answer::Replace));
        bench.until("the request", |bench| bench.hub.open() == ["a"]);
        bench.restart();
        *bench.disk.ids.lock().unwrap() = Some(id_of(10_977_524_102_549_849));
        bench.order(&id, Order::Resume);
        bench.until_status(&id, Status::Ended);
        assert_eq!(bench.read("a").unwrap(), b"theirs");
    }

    #[test]
    #[expect(clippy::disallowed_methods, reason = "a test's own folder")]
    fn engine_looks_again_after_waiting_for_a_held_file() {
        let bench = Bench::new();
        bench.host_file("a", b"theirs", "ms1");
        bench.write("a", b"mine");
        let target = bench.dest.join("a");
        bench.disk.hook(move |op, when| match op {
            Op::Replace(_) if when == When::Before => Act::Fail(denied()),
            Op::Pause if when == When::Before => {
                std::fs::write(&target, b"put there meanwhile").unwrap();
                Act::Go
            }
            _ => Act::Go,
        });
        let id = bench.start_counted(&["a"], Some(Answer::Replace));
        bench.until_status(&id, Status::Asking);
        bench.disk.hook(|_, _| Act::Go);
        asked_then_kept_both(&bench, &id, b"put there meanwhile", b"theirs");
    }

    /// `first` is saved as `name` by another download of the app, then `a` is
    /// placed there.
    fn saves_another(bench: &Bench, name: &str) {
        bench.host_file(&format!("other/{name}"), b"first", "ms1");
        let mut request = bench.request(&["x"]);
        request.items[0].name = name.to_string();
        request.items[0].source = format!("/home/me/other/{name}");
        let id = bench.engine.start(request).unwrap();
        bench.until("the other download", |bench| {
            bench.status(&id) == Status::Ended
        });
        assert_eq!(bench.items(&id), ["saved"]);
    }

    #[test]
    fn engine_asks_about_what_another_download_saved() {
        // While this one runs.
        let bench = held(b"theirs");
        let id = bench.start_counted(&["a"], Some(Answer::Replace));
        bench.until("the request", |bench| bench.hub.open() == ["a"]);
        saves_another(&bench, "a");
        bench.hub.release("a");
        asked_then_kept_both(&bench, &id, b"first", b"theirs");

        // Between the count and the click.
        let bench = Bench::new();
        bench.host_file("a", b"theirs", "ms1");
        let mut request = bench.request(&["a"]);
        let count = bench
            .engine
            .count(&request.folder_id, &request.items)
            .unwrap();
        request.count_id = Some(count.count_id);
        request.existing = Some(Answer::Replace);
        saves_another(&bench, "a");
        let id = bench.engine.start(request).unwrap();
        asked_then_kept_both(&bench, &id, b"first", b"theirs");
    }

    #[test]
    fn engine_asks_about_what_another_saved_around_a_save_dialog() {
        for saved_while_open in [true, false] {
            let bench = Bench::new();
            bench.host_file("a", b"theirs", "ms1");
            let chosen = Some(bench.dest.join("a"));
            bench.engine.save_dialog_opened();
            let chosen = if saved_while_open {
                saves_another(&bench, "a");
                bench.engine.save_dialog_closed(chosen).unwrap()
            } else {
                let chosen = bench.engine.save_dialog_closed(chosen).unwrap();
                saves_another(&bench, "a");
                chosen
            };
            let id = bench.start_from_dialog("a", chosen);
            asked_then_kept_both(&bench, &id, b"first", b"theirs");
        }
        // A file that was there is the one the dialog asked about.
        let bench = Bench::new();
        bench.host_file("a", b"theirs", "ms1");
        bench.write("a", b"mine");
        bench.engine.save_dialog_opened();
        let chosen = bench.engine.save_dialog_closed(Some(bench.dest.join("a")));
        let id = bench.start_from_dialog("a", chosen.unwrap());
        bench.until_status(&id, Status::Ended);
        assert_eq!(bench.read("a").unwrap(), b"theirs");
    }

    #[cfg(windows)]
    #[test]
    fn engine_asks_about_what_another_saved_under_another_case() {
        let bench = held(b"theirs");
        let id = bench.start_counted(&["a"], Some(Answer::Replace));
        bench.until("the request", |bench| bench.hub.open() == ["a"]);
        saves_another(&bench, "A");
        bench.hub.release("a");
        bench.until_status(&id, Status::Asking);
        assert_eq!(bench.read("a").unwrap(), b"first");
        bench.hub.forget();
        bench.answer(&id, &[0], Answer::KeepBoth);
        bench.until_status(&id, Status::Ended);
        assert_eq!(bench.hub.asked(), [""; 0]);
        assert_eq!(bench.tree(), ["A", "a (2)"]);
    }

    #[test]
    #[expect(clippy::disallowed_methods, reason = "a test's own folder")]
    fn engine_fails_without_a_step_that_refuses_a_taken_name() {
        let bench = Bench::new();
        bench.host_file("a", b"theirs", "ms1");
        let target = bench.dest.join("a");
        bench.disk.hook(move |op, when| {
            let refuses = matches!(op, Op::TakeName(_) | Op::Link(_));
            if refuses && when == When::Before {
                // Too late for the look before it.
                std::fs::write(&target, b"appeared").unwrap();
                return Act::Fail(std::io::ErrorKind::Unsupported.into());
            }
            Act::Go
        });
        let id = bench.start(&["a"]);
        bench.until_status(&id, Status::Ended);
        assert_eq!(bench.items(&id), ["failed"]);
        assert_eq!(bench.read("a").unwrap(), b"appeared");
        assert_eq!(bench.read(&bench.partials()[0]).unwrap(), b"theirs");
    }

    #[test]
    #[expect(clippy::disallowed_methods, reason = "a test's own folder")]
    fn engine_takes_the_name_of_a_target_that_is_gone() {
        let bench = held(b"theirs");
        bench.write("a", b"mine");
        let id = bench.start_counted(&["a"], Some(Answer::Replace));
        bench.until("the request", |bench| bench.hub.open() == ["a"]);
        std::fs::remove_file(bench.dest.join("a")).unwrap();
        bench.hub.release("a");
        bench.until_status(&id, Status::Ended);
        assert_eq!(bench.tree(), ["a"]);
        assert_eq!(bench.read("a").unwrap(), b"theirs");
    }

    #[test]
    fn engine_cancel_as_a_file_is_placed() {
        for existing in [false, true] {
            // Between its last byte and its name.
            let bench = Bench::new();
            bench.host_file("a", b"theirs", "ms1");
            if existing {
                bench.write("a", b"mine");
            }
            let stopped = Stopped::at(&bench.disk, When::Before, |op| *op == Op::Sync);
            let id = bench.start_counted(&["a"], Some(Answer::Replace));
            stopped.arrived();
            bench.cancel(&id);
            stopped.go();
            bench.until_status(&id, Status::Ended);
            assert_eq!(bench.items(&id), ["cancelled"]);
            assert_eq!(bench.read("a"), existing.then(|| b"mine".to_vec()));
            assert_eq!(bench.partials(), [""; 0]);

            // While it waits for a file another program holds.
            let bench = Bench::new();
            bench.host_file("a", b"theirs", "ms1");
            if existing {
                bench.write("a", b"mine");
            }
            let (go, waits) = (
                Arc::new(AtomicBool::new(false)),
                Arc::new(AtomicBool::new(false)),
            );
            let (held, arrived) = (go.clone(), waits.clone());
            bench.disk.hook(move |op, when| match op {
                Op::TakeName(_) | Op::Replace(_)
                    if when == When::Before && !arrived.load(Ordering::SeqCst) =>
                {
                    Act::Fail(denied())
                }
                Op::Pause if when == When::Before => {
                    arrived.store(true, Ordering::SeqCst);
                    Act::Wait(held.clone())
                }
                _ => Act::Go,
            });
            let id = bench.start_counted(&["a"], Some(Answer::Replace));
            bench.until("the pause", |_| waits.load(Ordering::SeqCst));
            bench.cancel(&id);
            go.store(true, Ordering::SeqCst);
            bench.until_status(&id, Status::Ended);
            assert_eq!(bench.items(&id), ["cancelled"]);
            assert_eq!(bench.read("a"), existing.then(|| b"mine".to_vec()));
            assert_eq!(bench.partials(), [""; 0]);

            // Once it has its name.
            let bench = Bench::new();
            bench.host_file("a", b"theirs", "ms1");
            if existing {
                bench.write("a", b"mine");
            }
            let stopped = Stopped::at(&bench.disk, When::After, |op| {
                matches!(op, Op::TakeName(_) | Op::Replace(_))
            });
            let id = bench.start_counted(&["a"], Some(Answer::Replace));
            stopped.arrived();
            let (engine, cancelled) = (bench.engine.clone(), id.clone());
            let cancel =
                std::thread::spawn(move || engine.order(&cancelled, Order::Cancel { items: None }));
            bench.until("the order", |bench| bench.items(&id) == ["cancelled"]);
            stopped.go();
            cancel.join().unwrap().unwrap();
            bench.until_status(&id, Status::Ended);
            assert_eq!(bench.items(&id), ["saved"]);
            assert_eq!(bench.tree(), ["a"]);
            assert_eq!(bench.read("a").unwrap(), b"theirs");
        }
    }
}
