//! The downloads of a host's files and folders (#840): the shell runs them,
//! holds their state and records it; the page gives plans and orders, and shows
//! the state it is given.
//!
//! Every order, and every step on the disk, is recorded before it is done, and
//! what the step came to after it ([`crate::download_record`]), so that the next
//! start knows of every partial and of every file that took its name. One file at a time takes its name, over
//! all the downloads: two of them can then never act on one name together,
//! however it is spelled.
//!
//! Nothing here logs a path or a name: they are the user's.

use crate::download_disk::{Disk, FileId, Known, Seen};
use crate::download_record::{
    is_one_name, records_in, Answer, Change, Counted, Counts, Download, Head, Interruption, Item,
    Journal, Kind, Leftover, Mode, PlanItem, State, PARTIAL_END,
};
use crate::downloads::{
    self, is_the_partial, long_path, settle_file, settle_folder, Placement, Settled, Source,
};
use crate::native_messages as messages;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};
use std::fs::File;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::Duration;

/// The pause before a file, or a download that waits for its host, is tried again.
const RETRY_PAUSE: Duration = Duration::from_secs(5);
/// How many responses in a row may bring a file no further before it fails.
const TRIES: u32 = 3;
/// Under this, a file is asked whole again.
const LEAST_KEPT: u64 = 64 * 1024;
/// What is kept is recorded at least this often while bytes come.
const RECORD_BYTES: u64 = 8 * 1024 * 1024;
const RECORD_EVERY: Duration = Duration::from_secs(1);
/// The bytes one write takes from the hub's response.
const CHUNK_BYTES: usize = 256 * 1024;
/// How often the page hears of what changed, and time is looked at.
const TICK: Duration = Duration::from_millis(250);
/// The same while nothing is in progress.
const IDLE_TICK: Duration = Duration::from_secs(60);
const DAY_MS: u64 = 24 * 60 * 60 * 1000;
/// The counts of existing files kept for a start: the card shows one.
const COUNTS_KEPT: usize = 8;
const LAST_FOLDER: &str = "last-folder.json";

/// What a request for a file needs.
pub(crate) struct Ask {
    pub client: reqwest::Client,
    pub url: String,
    pub token: String,
}

/// Why a download waits by itself.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum WaitsFor {
    Hub,
    /// The hub does not take the app's token, or cannot check it.
    Token,
    Host,
    /// The hub says that file transfers are turned off.
    FileTransfer,
}

/// The engine's surroundings, which a test replaces.
pub(crate) trait World: Send + Sync {
    /// Time that only goes forward.
    fn now(&self) -> Duration;
    /// Milliseconds since the epoch.
    fn wall(&self) -> u64;
    fn disk(&self) -> &dyn Disk;
    /// The hub as it is reached now, with the app's current token.
    fn ask(&self, host_id: &str, path: &str) -> Result<Ask, WaitsFor>;
    fn locale(&self) -> &'static str;
    /// The system's Downloads folder.
    fn downloads_folder(&self) -> Option<PathBuf>;
    /// Tell the page what changed.
    fn changed(&self, update: &Update);
    /// Tell what quitting asks and the tray shows. `rev` grows; a lower one is late.
    fn report(&self, rev: u64, report: Report);
}

/// The downloads in progress, for the quit question and the tray.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct Report {
    pub in_progress: u32,
    /// Of those, the ones that wait for their host or for an answer.
    pub waiting: u32,
    pub percent: Option<u8>,
}

/// The page's request for a download.
#[derive(Debug, Deserialize)]
pub(crate) struct StartRequest {
    pub folder_id: String,
    pub label: String,
    pub host_id: String,
    pub host_name: String,
    pub terminal: String,
    pub items: Vec<PlanItem>,
    /// The count the card showed.
    #[serde(default)]
    pub count_id: Option<String>,
    /// The card's answer for what that count found; none asks for each.
    #[serde(default)]
    pub existing: Option<Answer>,
}

/// A question the page showed, by its item and its number.
#[derive(Clone, Copy, Debug, Deserialize)]
pub(crate) struct Asked {
    pub item: u32,
    pub question: u64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "snake_case", tag = "order")]
pub(crate) enum Order {
    Pause,
    PauseNow,
    Resume,
    /// None is every item.
    Retry {
        items: Option<Vec<u32>>,
    },
    Cancel {
        items: Option<Vec<u32>>,
    },
    Answer {
        questions: Vec<Asked>,
        answer: Answer,
    },
    /// Forget a download that ended.
    Dismiss,
    /// Forget a download, and remove its partials.
    Discard,
}

/// The state of a download, as the page shows it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Status {
    Running,
    /// By itself, for what `waits_for` says.
    Waiting,
    /// Only answers are left to wait for.
    Asking,
    Pausing,
    Paused,
    Interrupted,
    Ended,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub(crate) struct DownloadView {
    pub id: String,
    pub label: String,
    pub host_id: String,
    pub host_name: String,
    pub terminal: String,
    /// The destination, to show.
    pub folder: String,
    pub started: u64,
    /// The last byte or order: the days an unfinished one is kept count from it.
    pub last: u64,
    pub status: Status,
    pub waits_for: Option<WaitsFor>,
    pub interruption: Option<Interruption>,
    pub counts: Counts,
    /// Files being fetched or placed.
    pub under_way: u32,
    pub written: u64,
    pub total: u64,
    /// Whether anything is still to fetch, so that Resume needs the host.
    pub to_fetch: bool,
    /// Whether dismissing it removes a file fetched whole.
    pub holds_partial: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub(crate) struct Question {
    pub number: u64,
    /// The file there, when it can be replaced.
    pub size: Option<u64>,
    /// Milliseconds since the epoch.
    pub modified: Option<i64>,
    pub can_replace: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub(crate) struct ItemView {
    pub item: u32,
    /// The name it has here.
    pub name: String,
    pub parent: Option<u32>,
    pub kind: Kind,
    /// `waiting`, `under_way`, `asking`, `saved`, `skipped`, `cancelled` or `failed`.
    pub state: &'static str,
    pub written: u64,
    pub total: Option<u64>,
    pub reason: Option<String>,
    pub code: Option<String>,
    pub question: Option<Question>,
}

/// One download with its items: all of them in the whole state, the changed ones
/// in an update.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub(crate) struct Listed {
    #[serde(flatten)]
    pub download: DownloadView,
    pub items: Vec<ItemView>,
}

/// The whole state. An update whose `rev` is not above this one is in it.
#[derive(Clone, Debug, Serialize)]
pub(crate) struct Whole {
    pub rev: u64,
    pub downloads: Vec<Listed>,
}

/// What changed since the last update.
#[derive(Clone, Debug, Serialize)]
pub(crate) struct Update {
    pub rev: u64,
    pub downloads: Vec<Listed>,
    /// Downloads that are no longer listed.
    pub removed: Vec<String>,
    /// Partials could not be removed: [`Engine::take_notices`] names them.
    pub notices: bool,
}

/// Partials the person is told of, once.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub(crate) struct Notice {
    pub label: String,
    pub folder: String,
    pub partials: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub(crate) struct Folder {
    pub folder_id: String,
    pub display: String,
}

/// What of a plan is already in a folder.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub(crate) struct Count {
    pub count_id: String,
    /// Files whose name a file has.
    pub existing: Vec<u32>,
    /// Items whose name something of another kind has, never replaced.
    pub other_kind: Vec<u32>,
}

/// What "Show in folder" shows.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Reveal {
    /// A file downloaded alone, under the name it took.
    File(PathBuf),
    Folder(PathBuf),
}

#[derive(Clone)]
struct Destination {
    path: PathBuf,
    /// The save dialog's own question is the answer for the file it saw.
    agreed: Option<(String, Known)>,
    /// Chosen by a save dialog: not the last folder used.
    single: bool,
}

struct Counting {
    id: String,
    folder_id: String,
    /// What was seen under each name of the plan, by its path there.
    seen: HashMap<Vec<String>, Option<Known>>,
}

/// An item a thread works on.
struct Run {
    stop: Arc<AtomicBool>,
    /// Set by Cancel: a Retry then starts another run, this one records nothing.
    cancelled: Arc<AtomicBool>,
    written: Arc<AtomicU64>,
}

/// How a file fares, answer after answer.
#[derive(Default)]
struct Tries {
    /// The furthest byte it reached.
    furthest: u64,
    /// The answers in a row that did not go past it.
    in_vain: u32,
    not_before: Duration,
}

/// One download of this run of the app.
struct Live {
    journal: Journal,
    download: Download,
    runs: HashMap<u32, Run>,
    waits: Option<(WaitsFor, Duration)>,
    /// Lasterm no longer has its host.
    host_gone: bool,
    tries: HashMap<u32, Tries>,
    /// Every file may start again from zero once if it changed: Resume was clicked.
    resumed: bool,
    /// The same for these: Retry was clicked.
    retried: HashSet<u32>,
    /// Those that did since the click.
    started_again: HashSet<u32>,
    questions: HashMap<u32, u64>,
    /// What happened on the disk and could not be written: it goes first in the
    /// next record.
    unrecorded: Vec<Change>,
    changed: Changed,
}

/// What the page has not heard of yet.
#[derive(Default)]
struct Changed {
    download: bool,
    every_item: bool,
    items: BTreeSet<u32>,
}

impl Live {
    fn new(journal: Journal, download: Download) -> Self {
        Self {
            journal,
            download,
            runs: HashMap::new(),
            waits: None,
            host_gone: false,
            tries: HashMap::new(),
            resumed: false,
            retried: HashSet::new(),
            started_again: HashSet::new(),
            questions: HashMap::new(),
            unrecorded: Vec::new(),
            changed: Changed {
                download: true,
                every_item: true,
                items: BTreeSet::new(),
            },
        }
    }

    /// Record `changes`, then apply them; none is applied when they cannot be recorded.
    fn record(&mut self, disk: &dyn Disk, changes: Vec<Change>) -> io::Result<()> {
        let mut lines = self.unrecorded.clone();
        lines.extend(changes.iter().cloned());
        if !lines.is_empty() {
            self.journal.write(disk, &lines)?;
        }
        self.unrecorded.clear();
        for change in changes {
            self.apply(change);
        }
        Ok(())
    }

    fn apply(&mut self, change: Change) {
        self.changed.download = true;
        match &change {
            Change::Partial { item, .. }
            | Change::Created { item, .. }
            | Change::FromZero { item, .. }
            | Change::Kept { item, .. }
            | Change::Abandoned { item }
            | Change::Placing { item, .. }
            | Change::Saved { item, .. }
            | Change::Asking { item, .. } => {
                self.changed.items.insert(*item);
            }
            // What a folder holds follows it.
            Change::Failed { item, .. } | Change::Skipped { item } => {
                self.changed.items.insert(*item);
                self.changed.every_item |= self.download.item(*item).is_folder();
            }
            Change::Mode { .. }
            | Change::Answered { .. }
            | Change::Cancelled { .. }
            | Change::Retried { .. } => self.changed.every_item = true,
            Change::Cleaned { .. } | Change::Told | Change::Probe => {}
        }
        if let Change::Asking { item, .. } = &change {
            // Another question than the last one about this item.
            self.questions.remove(item);
        }
        self.download.apply(change);
    }

    fn stop(&self, item: u32) {
        if let Some(run) = self.runs.get(&item) {
            run.stop.store(true, Ordering::SeqCst);
        }
    }

    fn stop_all(&self) {
        for item in self.runs.keys() {
            self.stop(*item);
        }
    }

    fn listed(&self) -> bool {
        self.download.mode != Mode::Discarded
    }

    /// The next item to work on, in the plan's order.
    fn next(&self, now: Duration) -> Option<u32> {
        if self.download.mode != Mode::Running {
            return None;
        }
        // While the host is out of reach, one file at a time finds out.
        let fetches = match self.waits {
            None => true,
            Some((_, until)) => until <= now,
        };
        self.download.ready.iter().copied().find(|index| {
            let item = self.download.item(*index);
            let rested = self
                .tries
                .get(index)
                .map_or(true, |tries| tries.not_before <= now);
            !self.runs.contains_key(index)
                && rested
                && (fetches || item.is_folder() || item.is_whole())
        })
    }

    fn only_asks(&self) -> bool {
        self.runs.is_empty() && self.download.ready.is_empty() && self.download.counts.asking > 0
    }

    /// What it waits for by itself. After an answer that ended early, the next
    /// try tells whether its host is still there.
    fn waits_for(&self) -> Option<WaitsFor> {
        let ready = &self.download.ready;
        let rests = self.download.mode == Mode::Running
            && self.runs.is_empty()
            && !ready.is_empty()
            && ready.iter().all(|item| self.tries.contains_key(item));
        self.waits
            .map(|(why, _)| why)
            .or_else(|| rests.then_some(WaitsFor::Host))
    }

    fn status(&self) -> Status {
        match self.download.mode {
            Mode::Running if self.waits_for().is_some() => Status::Waiting,
            Mode::Running if self.only_asks() => Status::Asking,
            Mode::Running => Status::Running,
            Mode::Pausing => Status::Pausing,
            Mode::Paused => Status::Paused,
            Mode::Interrupted(_) => Status::Interrupted,
            Mode::Ended | Mode::Discarded => Status::Ended,
        }
    }

    fn written(&self, index: u32) -> u64 {
        let item = self.download.item(index);
        match self.runs.get(&index) {
            Some(run) if !item.is_folder() => run.written.load(Ordering::Relaxed),
            _ => item.kept,
        }
    }

    /// The bytes written and wanted, of every item that is not left out.
    fn bytes(&self) -> (u64, u64) {
        let mut bytes = (0, 0);
        for (index, item) in self.download.items.iter().enumerate() {
            if matches!(item.state, State::Skipped | State::Cancelled) {
                continue;
            }
            let written = self.written(index as u32);
            bytes.0 += written;
            bytes.1 += item.total.or(item.plan.size).unwrap_or(0).max(written);
        }
        bytes
    }

    fn view(&self) -> DownloadView {
        let download = &self.download;
        let (written, total) = self.bytes();
        DownloadView {
            id: download.head.id.clone(),
            label: download.head.label.clone(),
            host_id: download.head.host_id.clone(),
            host_name: download.head.host_name.clone(),
            terminal: download.head.terminal.clone(),
            folder: download.head.root.display().to_string(),
            started: download.head.started,
            last: download.last,
            status: self.status(),
            waits_for: self.waits_for(),
            interruption: match download.mode {
                Mode::Interrupted(why) => Some(why),
                _ => None,
            },
            counts: download.counts,
            under_way: self.runs.len() as u32,
            written,
            total,
            to_fetch: download
                .items
                .iter()
                .any(|item| item.state == State::Waiting && !item.is_folder() && !item.is_whole()),
            holds_partial: download.counts.unplaced > 0,
        }
    }

    fn item_view(&mut self, index: u32, numbers: &mut u64) -> ItemView {
        let item = self.download.item(index);
        let mut view = ItemView {
            item: index,
            name: item.name.clone().unwrap_or_else(|| item.plan.name.clone()),
            parent: item.plan.parent,
            kind: item.plan.kind,
            state: match &item.state {
                State::Waiting if self.runs.contains_key(&index) => "under_way",
                State::Waiting => "waiting",
                State::Asking { .. } => "asking",
                State::Saved => "saved",
                State::Skipped => "skipped",
                State::Cancelled => "cancelled",
                State::Failed { .. } => "failed",
            },
            written: self.written(index),
            total: item.total.or(item.plan.size),
            reason: None,
            code: None,
            question: None,
        };
        match &item.state {
            State::Failed { reason, code, .. } => {
                view.reason = Some(reason.clone());
                view.code = code.clone();
            }
            State::Asking { seen } => {
                let seen = *seen;
                let number = *self.questions.entry(index).or_insert_with(|| {
                    *numbers += 1;
                    *numbers
                });
                view.question = Some(Question {
                    number,
                    size: seen.map(|seen| seen.size),
                    modified: seen.map(|seen| {
                        seen.modified.0 * 1000 + i64::from(seen.modified.1 / 1_000_000)
                    }),
                    can_replace: seen.is_some(),
                });
            }
            _ => {}
        }
        view
    }
}

#[derive(Default)]
struct Inner {
    /// In the order they started.
    live: Vec<Live>,
    max_concurrent: usize,
    /// None until the hub said it.
    keep_days: Option<u32>,
    /// Files under way, over every download.
    under_way: usize,
    rev: u64,
    /// The last question's number.
    numbers: u64,
    removed: Vec<String>,
    notices: bool,
    reported: Report,
    /// Of the bytes of the downloads in progress, as of the last tick: counting
    /// them reads every item.
    percent: Option<u8>,
    destinations: HashMap<String, Destination>,
    counts: VecDeque<Counting>,
    /// Save dialogs on screen, and the files saved while one was.
    dialogs: usize,
    saved_meanwhile: HashSet<FileId>,
    expiry_seen: Option<Duration>,
}

impl Inner {
    fn find(&mut self, id: &str) -> Option<&mut Live> {
        self.live
            .iter_mut()
            .find(|live| live.download.head.id == id)
    }
}

/// How one try at an item ended.
enum End {
    /// What it came to is recorded, or an order stopped it.
    Done,
    /// The partial was no use: start again at once.
    Again,
    Waits(WaitsFor),
    /// The answer ended early, or brought nothing that can be used.
    Vain {
        reached: u64,
        reason: String,
        code: Option<String>,
    },
    Fails {
        reason: String,
        code: Option<String>,
    },
    HostGone,
    FolderMissing,
    NotRecorded,
}

/// What a thread needs of the item it works on.
struct Work {
    id: String,
    index: u32,
    item: Item,
    root: PathBuf,
    /// The names of the folders below the destination that hold it.
    folders: Vec<String>,
    host_id: String,
    stop: Arc<AtomicBool>,
    cancelled: Arc<AtomicBool>,
    written: Arc<AtomicU64>,
}

impl Work {
    fn dir(&self) -> PathBuf {
        folder_path(&self.root, &self.folders)
    }
}

fn folder_path(root: &Path, folders: &[impl AsRef<Path>]) -> PathBuf {
    let mut path = root.to_path_buf();
    path.extend(folders);
    path
}

pub(crate) struct Engine {
    world: Box<dyn World>,
    /// The shell's own folder for the records.
    records: PathBuf,
    inner: Mutex<Inner>,
    wake: Condvar,
    /// Held while a file takes its name and until that is recorded.
    door: Mutex<()>,
}

impl Engine {
    /// The downloads recorded in `records`, none of them moving.
    pub fn open(world: Box<dyn World>, records: PathBuf) -> Arc<Self> {
        let mut inner = Inner {
            max_concurrent: 2,
            ..Inner::default()
        };
        for path in records_in(&records) {
            // One that cannot be read stays as it is.
            let Some((journal, mut download)) = Journal::load(&path) else {
                continue;
            };
            // Killed after its last file and before that was recorded, it ended too.
            let over = !download.has_work();
            download.mode = match download.mode {
                Mode::Running | Mode::Pausing if !over => Mode::Interrupted(Interruption::Closed),
                Mode::Running | Mode::Pausing | Mode::Ended if download.counts.unplaced > 0 => {
                    Mode::Interrupted(Interruption::NotPlaced)
                }
                // Forgotten, but for the partials it could not remove.
                Mode::Running | Mode::Pausing | Mode::Ended => Mode::Discarded,
                mode => mode,
            };
            inner.live.push(Live::new(journal, download));
        }
        inner
            .live
            .sort_by_key(|live| (live.download.head.started, live.download.head.id.clone()));
        Arc::new(Self {
            world,
            records,
            inner: Mutex::new(inner),
            wake: Condvar::new(),
            door: Mutex::new(()),
        })
    }

    /// Remove what the last run could not, then follow time until the app ends.
    pub fn follow(self: &Arc<Self>) {
        let engine = self.clone();
        std::thread::spawn(move || {
            engine.clean_all();
            loop {
                engine.tick();
                let inner = engine.lock();
                let busy = inner
                    .live
                    .iter()
                    .any(|live| live.download.mode.in_progress() || live.changed.download);
                let wait = if busy { TICK } else { IDLE_TICK };
                drop(
                    engine
                        .wake
                        .wait_timeout(inner, wait)
                        .unwrap_or_else(|poisoned| poisoned.into_inner()),
                );
                if busy {
                    // A change does not cut the page's pause between two updates.
                    std::thread::sleep(TICK / 4);
                }
            }
        });
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn disk(&self) -> &dyn Disk {
        self.world.disk()
    }

    /// Give free places away, then tell what quitting would stop.
    fn leave(self: &Arc<Self>, mut inner: MutexGuard<'_, Inner>) {
        self.fill_places(&mut inner);
        let report = report_of(&inner);
        let news = (report != inner.reported).then(|| {
            inner.reported = report;
            inner.rev += 1;
            inner.rev
        });
        drop(inner);
        if let Some(rev) = news {
            self.world.report(rev, report);
        }
        self.wake.notify_all();
    }

    fn fill_places(self: &Arc<Self>, inner: &mut Inner) {
        let now = self.world.now();
        while inner.under_way < inner.max_concurrent {
            let Some((live, index)) = inner
                .live
                .iter_mut()
                .find_map(|live| live.next(now).map(|index| (live, index)))
            else {
                return;
            };
            let item = live.download.item(index).clone();
            let run = Run {
                stop: Arc::new(AtomicBool::new(false)),
                cancelled: Arc::new(AtomicBool::new(false)),
                written: Arc::new(AtomicU64::new(item.kept)),
            };
            let work = Work {
                id: live.download.head.id.clone(),
                index,
                folders: live
                    .download
                    .folder_of(index)
                    .unwrap_or_default()
                    .into_iter()
                    .map(str::to_string)
                    .collect(),
                item,
                root: live.download.head.root.clone(),
                host_id: live.download.head.host_id.clone(),
                stop: run.stop.clone(),
                cancelled: run.cancelled.clone(),
                written: run.written.clone(),
            };
            if let Some((_, until)) = &mut live.waits {
                if !work.item.is_folder() && !work.item.is_whole() {
                    // The others wait for what this one finds.
                    *until = Duration::MAX;
                }
            }
            live.runs.insert(index, run);
            live.changed.download = true;
            live.changed.items.insert(index);
            inner.under_way += 1;
            let engine = self.clone();
            std::thread::spawn(move || {
                let end = engine.work(&work);
                engine.finish(&work, end);
            });
        }
    }

    /// Record `changes` of an item, unless an order took it away meanwhile.
    fn note(&self, work: &Work, changes: Vec<Change>) -> Result<(), End> {
        let mut inner = self.lock();
        let Some(live) = inner.find(&work.id) else {
            return Err(End::Done);
        };
        if live.download.item(work.index).state != State::Waiting
            || work.cancelled.load(Ordering::SeqCst)
        {
            return Err(End::Done);
        }
        live.record(self.disk(), changes)
            .map_err(|_| End::NotRecorded)
    }

    // ── One item ────────────────────────────────────────────────────────────

    fn work(self: &Arc<Self>, work: &Work) -> End {
        if !self.disk().is_folder(&long_path(&work.root)) {
            return End::FolderMissing;
        }
        if let Some(end) = self.refuse_links(work) {
            return end;
        }
        if work.item.is_folder() {
            return self.create_folder(work);
        }
        let done = self
            .fetch(work)
            .and_then(|()| self.place(work).map_or(Ok(()), Err));
        done.err().unwrap_or(End::Done)
    }

    /// Nothing is written through a link below the destination.
    fn refuse_links(&self, work: &Work) -> Option<End> {
        let mut path = work.root.clone();
        let linked = work.folders.iter().any(|folder| {
            path.push(folder);
            matches!(self.disk().look(&long_path(&path)), Ok(Seen::Other))
        });
        linked.then(|| End::Fails {
            reason: messages::DOWNLOAD_FOLDER_IS_LINK
                .text(self.world.locale())
                .to_string(),
            code: None,
        })
    }

    fn create_folder(&self, work: &Work) -> End {
        let _door = self.door.lock();
        if self.still_to_place(work).is_none() {
            return End::Done;
        }
        let settled = settle_folder(
            self.disk(),
            &Placement {
                dir: &work.dir(),
                name: &work.item.plan.name,
                answer: work.item.answer,
                agreed: None,
                plan_has: &|name| self.plan_has(work, name),
            },
            work.item.name.as_deref(),
            &mut |name| self.about_to_take(work, name),
        );
        self.record_settled(work, settled)
    }

    /// The item of `work` as it is now. None when an order came first, or when
    /// nothing moves before Resume.
    fn still_to_place(&self, work: &Work) -> Option<Item> {
        let mut inner = self.lock();
        let live = inner.find(&work.id)?;
        let item = live.download.item(work.index);
        let interrupted = matches!(live.download.mode, Mode::Interrupted(_));
        let cancelled = work.cancelled.load(Ordering::SeqCst);
        (item.state == State::Waiting && !interrupted && !cancelled).then(|| item.clone())
    }

    fn plan_has(&self, work: &Work, name: &str) -> bool {
        self.lock()
            .find(&work.id)
            .is_some_and(|live| live.download.plan_has(work.index, name))
    }

    fn about_to_take(&self, work: &Work, name: &str) -> io::Result<()> {
        // Another download's file may have this name without its record saying
        // so yet: no name is taken before it does.
        for live in &mut self.lock().live {
            live.record(self.disk(), Vec::new())?;
        }
        let placing = Change::Placing {
            item: work.index,
            name: name.to_string(),
        };
        self.note(work, vec![placing]).map_err(|end| match end {
            End::NotRecorded => io::Error::other("not recorded"),
            _ => io::ErrorKind::Interrupted.into(),
        })
    }

    fn record_settled(&self, work: &Work, settled: Settled) -> End {
        let item = work.index;
        let change = match settled {
            Settled::Saved { name, partial_left } => {
                return self.record_saved(work, name, partial_left)
            }
            Settled::Asks(seen) => Change::Asking { item, seen },
            Settled::Skips => Change::Skipped { item },
            Settled::Refused(error) if error.kind() == io::ErrorKind::Interrupted => {
                return End::Done
            }
            Settled::Refused(_) => return End::NotRecorded,
            Settled::Failed(_) if !self.disk().is_folder(&long_path(&work.root)) => {
                return End::FolderMissing
            }
            Settled::Failed(error) => {
                let locale = self.world.locale();
                let why =
                    messages::DOWNLOAD_PLACE_FAILED.with_pair(locale, &work.item.plan.name, error);
                let partial = self.lock().find(&work.id).and_then(|live| {
                    let partial = live.download.item(item).partial.as_ref()?;
                    Some(partial.name.clone())
                });
                let reason = match &partial {
                    Some(partial) => messages::DOWNLOAD_KEPT_AS.with_pair(locale, why, partial),
                    None => why,
                };
                Change::Failed {
                    item,
                    reason,
                    code: None,
                    placement: partial.is_some(),
                }
            }
        };
        self.note(work, vec![change]).err().unwrap_or(End::Done)
    }

    /// The name is taken: it is saved, a cancel come meanwhile included.
    fn record_saved(&self, work: &Work, name: String, partial_left: bool) -> End {
        let target = work.dir().join(&name);
        let mut inner = self.lock();
        if inner.dialogs > 0 {
            if let Ok(Seen::File(Some(known))) = self.disk().look(&long_path(&target)) {
                inner.saved_meanwhile.insert(known.id);
            }
        }
        let Some(live) = inner.find(&work.id) else {
            return End::Done;
        };
        let saved = Change::Saved {
            item: work.index,
            name,
            partial_left,
        };
        if live.record(self.disk(), vec![saved.clone()]).is_err() {
            live.unrecorded.push(saved.clone());
            live.apply(saved);
            return End::NotRecorded;
        }
        End::Done
    }

    /// Bring the partial of `work` to its last byte. Err with how the try ended otherwise.
    fn fetch(&self, work: &Work) -> Result<(), End> {
        let mut item = work.item.clone();
        if item.partial.is_some() && !self.partial_holds(work, &item)? {
            if let Some(name) = self.taken_before(work, &item) {
                return Err(self.record_saved(work, name, false));
            }
            self.note(work, vec![Change::Abandoned { item: work.index }])?;
            item.partial = None;
            item.kept = 0;
            item.total = None;
            work.written.store(0, Ordering::Relaxed);
        }
        if item.is_whole() {
            return Ok(());
        }
        let host_gone = self
            .lock()
            .find(&work.id)
            .is_some_and(|live| live.host_gone);
        if host_gone {
            return Err(End::HostGone);
        }
        let from = item
            .etag
            .as_deref()
            .filter(|_| item.kept >= LEAST_KEPT)
            .map(|etag| (item.kept, etag));
        let ask = self
            .world
            .ask(&work.host_id, &work.item.plan.source)
            .map_err(End::Waits)?;
        let answer = downloads::fetch_part(
            &ask.client,
            &ask.url,
            &ask.token,
            &work.id,
            from,
            &work.stop,
        );
        let mut response = match answer {
            None => return Err(End::Done),
            Some(Ok(response)) => response,
            // It took the request, then nothing came.
            Some(Err(error)) if error.is_timeout() && !error.is_connect() => {
                return Err(self.vain(item.kept, None))
            }
            Some(Err(_)) => return Err(End::Waits(WaitsFor::Hub)),
        };
        let status = response.status();
        if status != 200 && status != 206 {
            let (code, message) = response.refusal();
            if work.stop.load(Ordering::SeqCst) {
                return Err(End::Done);
            }
            return Err(self.refused(&item, status, code, message));
        }
        self.host_answered(work);
        let etag = response.etag();
        let length = response.content_length();
        let (at, total, mut file) = if status == 206 {
            let total = item.total.unwrap_or(0);
            let wanted = format!("bytes {}-{}/{total}", item.kept, total.saturating_sub(1));
            let right = from.is_some()
                && response.content_range() == Some(wanted.as_str())
                && etag == item.etag
                && length.map_or(true, |length| length == total - item.kept);
            if !right {
                return Err(self.vain(item.kept, None));
            }
            (item.kept, total, self.go_on(work, &item, item.kept)?)
        } else {
            let locale = self.world.locale();
            let Some(total) = length else {
                return Err(End::Fails {
                    reason: messages::DOWNLOAD_MISSING_LENGTH.text(locale).to_string(),
                    code: None,
                });
            };
            let Some(etag) = etag else {
                return Err(self.vain(item.kept, None));
            };
            self.accept_version(work, item.etag.as_deref(), &etag)?;
            (0, total, self.fetch_whole(work, &item, etag, total)?)
        };
        self.write_body(work, &mut response, &mut file, at, total)
    }

    /// Whether the partial is there, the app's own, with every byte recorded.
    /// Err when that cannot be told now: its bytes are kept.
    fn partial_holds(&self, work: &Work, item: &Item) -> Result<bool, End> {
        let Some(partial) = &item.partial else {
            return Ok(false);
        };
        let Some(path) = partial_path(&work.dir(), &partial.name) else {
            return Ok(false);
        };
        match self.disk().look(&path) {
            Ok(Seen::File(Some(seen))) => Ok(partial.id == Some(seen.id) && seen.size >= item.kept),
            Ok(Seen::File(None)) => Err(self.held(item, &io::ErrorKind::PermissionDenied.into())),
            Err(error) => Err(self.held(item, &error)),
            Ok(_) => Ok(false),
        }
    }

    /// Another program may hold the partial of `item` for a moment: it is tried
    /// again, as after an answer that brought nothing.
    fn held(&self, item: &Item, error: &io::Error) -> End {
        End::Vain {
            reached: item.kept,
            reason: messages::DOWNLOAD_WRITE_FAILED.with(self.world.locale(), error),
            code: None,
        }
    }

    /// The name `item` had taken when the app ended before recording it: the
    /// file there is the one its partial was.
    fn taken_before(&self, work: &Work, item: &Item) -> Option<String> {
        let id = item.partial.as_ref()?.id?;
        let name = item.name.as_ref()?;
        match self.disk().look(&long_path(&work.dir().join(name))) {
            Ok(Seen::File(Some(seen))) if seen.id == id => Some(name.clone()),
            _ => None,
        }
    }

    fn host_answered(&self, work: &Work) {
        if let Some(live) = self.lock().find(&work.id) {
            if live.waits.take().is_some() {
                live.changed.download = true;
            }
        }
        self.wake.notify_all();
    }

    /// Whether a whole file of the version `etag` is taken, `known` being the
    /// one seen before.
    fn accept_version(&self, work: &Work, known: Option<&str>, etag: &str) -> Result<(), End> {
        let Some(known) = known.filter(|known| *known != etag) else {
            return Ok(());
        };
        let mut inner = self.lock();
        let Some(live) = inner.find(&work.id) else {
            return Err(End::Done);
        };
        // The same time in another unit tells nothing.
        if time_unit(known) == time_unit(etag) {
            let clicked = live.resumed || live.retried.contains(&work.index);
            if !clicked || !live.started_again.insert(work.index) {
                return Err(self.file_changed());
            }
        }
        live.tries.insert(work.index, Tries::default());
        Ok(())
    }

    fn file_changed(&self) -> End {
        End::Fails {
            reason: self.changed_text(),
            code: Some("FILE_CHANGED".to_string()),
        }
    }

    fn changed_text(&self) -> String {
        messages::DOWNLOAD_FILE_CHANGED
            .text(self.world.locale())
            .to_string()
    }

    /// An answer that brought nothing past `reached`.
    fn vain(&self, reached: u64, refusal: Option<(String, Option<String>)>) -> End {
        let (code, reason) = match refusal {
            Some((code, message)) => (Some(code), message),
            None => (None, None),
        };
        End::Vain {
            reached,
            reason: reason.unwrap_or_else(|| {
                messages::DOWNLOAD_NO_ANSWER
                    .text(self.world.locale())
                    .to_string()
            }),
            code,
        }
    }

    fn refused(
        &self,
        item: &Item,
        status: u16,
        code: Option<String>,
        message: Option<String>,
    ) -> End {
        let locale = self.world.locale();
        match code.as_deref() {
            Some("HOST_NOT_CONNECTED") => End::Waits(WaitsFor::Host),
            Some("FILE_TRANSFER_DISABLED") => End::Waits(WaitsFor::FileTransfer),
            Some("AUTH_REQUIRED" | "AUTH_INVALID" | "AUTH_UNAVAILABLE") => {
                End::Waits(WaitsFor::Token)
            }
            Some("HOST_NOT_FOUND") => End::HostGone,
            Some("FILE_CHANGED") => self.vain(
                item.kept,
                Some(("FILE_CHANGED".to_string(), Some(self.changed_text()))),
            ),
            Some(code @ ("RANGE_NOT_SATISFIABLE" | "FILE_ACCESS_FAILED")) => {
                self.vain(item.kept, Some((code.to_string(), message)))
            }
            // Its route may have sent no body with it.
            None if status == 416 => self.vain(item.kept, None),
            _ => End::Fails {
                reason: message.unwrap_or_else(|| {
                    let why = code
                        .clone()
                        .unwrap_or_else(|| messages::DOWNLOAD_NO_REASON.text(locale).to_string());
                    messages::DOWNLOAD_REFUSED.with(locale, why)
                }),
                code,
            },
        }
    }

    /// Why a step on the disk failed: the destination may have gone.
    fn disk_failed(&self, work: &Work, text: messages::Message, error: io::Error) -> End {
        if !self.disk().is_folder(&long_path(&work.root)) {
            return End::FolderMissing;
        }
        End::Fails {
            reason: text.with(self.world.locale(), error),
            code: None,
        }
    }

    /// The partial of `item`, cut to its first `length` bytes, to write after them.
    fn go_on(&self, work: &Work, item: &Item, length: u64) -> Result<File, End> {
        let again = || {
            self.note(work, vec![Change::Abandoned { item: work.index }])
                .err()
                .unwrap_or(End::Again)
        };
        self.refuse_links(work).map_or(Ok(()), Err)?;
        let Some(partial) = &item.partial else {
            return Err(again());
        };
        let Some(path) = partial_path(&work.dir(), &partial.name) else {
            return Err(again());
        };
        let mut file = match self.disk().open_partial(&path) {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Err(again()),
            Err(error) => return Err(self.held(item, &error)),
        };
        // Looked at through the file itself: it is the one that gets cut.
        match self.disk().identify(&file) {
            Ok(seen) if partial.id == Some(seen.id) && seen.size >= length => {}
            Ok(_) => return Err(again()),
            Err(error) => return Err(self.held(item, &error)),
        }
        self.disk()
            .cut(&mut file, length)
            .map_err(|error| self.disk_failed(work, messages::DOWNLOAD_WRITE_FAILED, error))?;
        Ok(file)
    }

    /// An empty partial, recorded as holding nothing yet of the version `etag`.
    fn fetch_whole(&self, work: &Work, item: &Item, etag: String, total: u64) -> Result<File, End> {
        let index = work.index;
        let nothing_yet = Change::FromZero {
            item: index,
            etag,
            total,
        };
        work.written.store(0, Ordering::Relaxed);
        if item.partial.is_some() {
            // Recorded before the old bytes go: no length ever stands beside
            // another version's ETag.
            self.note(work, vec![nothing_yet])?;
            return self.go_on(work, item, 0);
        }
        let name = downloads::partial_name(&item.plan.name, &downloads::random_hex());
        let path = long_path(&work.dir().join(&name));
        self.note(work, vec![Change::Partial { item: index, name }])?;
        self.refuse_links(work).map_or(Ok(()), Err)?;
        let created = self
            .disk()
            .create_partial(&path)
            .and_then(|file| self.disk().identify(&file).map(|known| (file, known.id)));
        let (file, id) = created
            .map_err(|error| self.disk_failed(work, messages::DOWNLOAD_CREATE_FAILED, error))?;
        self.note(work, vec![Change::Created { item: index, id }, nothing_yet])?;
        Ok(file)
    }

    /// Write what the hub sends after byte `at`, recording what is on the disk.
    fn write_body(
        &self,
        work: &Work,
        response: &mut impl Read,
        file: &mut File,
        mut at: u64,
        total: u64,
    ) -> Result<(), End> {
        let mut recorded = at;
        let mut recorded_at = self.world.now();
        let mut buffer = vec![0u8; CHUNK_BYTES];
        let keep = |file: &File, at: u64, recorded: &mut u64| {
            if at == *recorded && at != total {
                return Ok(());
            }
            self.disk()
                .sync(file)
                .map_err(|error| self.disk_failed(work, messages::DOWNLOAD_WRITE_FAILED, error))?;
            *recorded = at;
            let kept = Change::Kept {
                item: work.index,
                bytes: at,
                at: self.world.wall(),
            };
            self.note(work, vec![kept])
        };
        let mut stopped = false;
        while at < total {
            if work.stop.load(Ordering::SeqCst) {
                stopped = true;
                break;
            }
            let read = match response.read(&mut buffer) {
                Ok(read) if read > 0 && at + read as u64 <= total => read,
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                _ => break,
            };
            self.disk()
                .write(file, &buffer[..read])
                .map_err(|error| self.disk_failed(work, messages::DOWNLOAD_WRITE_FAILED, error))?;
            at += read as u64;
            work.written.store(at, Ordering::Relaxed);
            let now = self.world.now();
            let much = at - recorded + CHUNK_BYTES as u64 > RECORD_BYTES;
            if at < total && (much || now.saturating_sub(recorded_at) >= RECORD_EVERY) {
                keep(file, at, &mut recorded)?;
                recorded_at = now;
            }
        }
        keep(file, at, &mut recorded)?;
        if at == total {
            return Ok(());
        }
        if stopped || work.stop.load(Ordering::SeqCst) {
            return Err(End::Done);
        }
        Err(End::Vain {
            reached: at,
            reason: messages::DOWNLOAD_ENDED_EARLY.with_pair(self.world.locale(), at, total),
            code: None,
        })
    }

    /// Give the whole partial its name. None once that is recorded.
    fn place(&self, work: &Work) -> Option<End> {
        let _door = self.door.lock();
        if !self.disk().is_folder(&long_path(&work.root)) {
            return Some(End::FolderMissing);
        }
        let item = self.still_to_place(work)?;
        let partial = item.partial.as_ref()?;
        let path = partial_path(&work.dir(), &partial.name)?;
        // A link given its name, whose partial was still to remove.
        if let Some(name) = self.taken_before(work, &item) {
            return Some(self.record_saved(work, name, true));
        }
        if let Some(end) = self.refuse_links(work) {
            return Some(end);
        }
        // What a kill left past the last byte recorded is no part of the file.
        let whole = matches!(self.disk().look(&path), Ok(Seen::File(Some(seen)))
            if partial.id == Some(seen.id) && seen.size == item.kept);
        if !whole {
            if let Err(end) = self.go_on(work, &item, item.kept) {
                return Some(end);
            }
        }
        let settled = settle_file(
            self.disk(),
            &Placement {
                dir: &work.dir(),
                name: &item.plan.name,
                answer: item.answer,
                agreed: item.agreed,
                plan_has: &|name| self.plan_has(work, name),
            },
            &path,
            &mut |name| self.about_to_take(work, name),
        );
        Some(self.record_settled(work, settled))
    }

    /// Take in how a try ended, and free its place.
    fn finish(self: &Arc<Self>, work: &Work, end: End) {
        let index = work.index;
        let now = self.world.now();
        let mut inner = self.lock();
        let Some(live) = inner.find(&work.id) else {
            inner.under_way -= 1;
            return self.leave(inner);
        };
        live.runs.remove(&index);
        // A removed host fails other files too, each with a partial to remove.
        let to_clean = (!matches!(end, End::HostGone)).then_some(index);
        if let Some((_, until)) = &mut live.waits {
            *until = now.min(*until);
        }
        live.changed.download = true;
        live.changed.items.insert(index);
        let failed = |reason, code| Change::Failed {
            item: index,
            reason,
            code,
            placement: false,
        };
        let item = live.download.item(index);
        let kept = item.kept;
        let recorded = if item.state != State::Waiting || work.cancelled.load(Ordering::SeqCst) {
            // An order came first: only the record matters now.
            match end {
                End::NotRecorded => Err(io::Error::other("not recorded")),
                _ => Ok(()),
            }
        } else {
            match end {
                End::Done | End::Again => Ok(()),
                End::Waits(_) if !live.download.mode.in_progress() => Ok(()),
                End::Waits(why) => {
                    live.waits = Some((why, now + RETRY_PAUSE));
                    Ok(())
                }
                End::Vain {
                    reached,
                    reason,
                    code,
                } => {
                    let tries = live.tries.entry(index).or_insert_with(|| Tries {
                        furthest: work.item.kept,
                        ..Tries::default()
                    });
                    if reached > tries.furthest {
                        tries.furthest = reached;
                        tries.in_vain = 0;
                    } else {
                        tries.in_vain += 1;
                    }
                    tries.not_before = now + RETRY_PAUSE;
                    if tries.in_vain >= TRIES {
                        live.record(self.disk(), vec![failed(reason, code)])
                    } else {
                        Ok(())
                    }
                }
                End::Fails { reason, code } => live.record(self.disk(), vec![failed(reason, code)]),
                End::HostGone => self.fail_what_is_to_fetch(live),
                End::FolderMissing => {
                    self.interrupt(live, Interruption::FolderMissing);
                    Ok(())
                }
                End::NotRecorded => Err(io::Error::other("not recorded")),
            }
        };
        debug_assert!(kept <= live.download.item(index).total.unwrap_or(u64::MAX));
        if recorded.is_err() {
            self.interrupt(live, Interruption::NotRecorded);
        }
        drop(inner);
        self.clean(&work.id, to_clean);
        let mut inner = self.lock();
        inner.under_way -= 1;
        self.settle_mode(&mut inner, &work.id);
        self.leave(inner);
    }

    /// The host is gone from Lasterm: what is not here will not come.
    fn fail_what_is_to_fetch(&self, live: &mut Live) -> io::Result<()> {
        live.host_gone = true;
        live.waits = None;
        let reason = messages::DOWNLOAD_HOST_REMOVED.text(self.world.locale());
        let changes = (0..live.download.items.len() as u32)
            .filter(|index| {
                let item = live.download.item(*index);
                item.state == State::Waiting
                    && !item.is_folder()
                    && !item.is_whole()
                    && !live.runs.contains_key(index)
            })
            .map(|item| Change::Failed {
                item,
                reason: reason.to_string(),
                code: Some("HOST_NOT_FOUND".to_string()),
                placement: false,
            })
            .collect();
        live.record(self.disk(), changes)
    }

    /// Nothing of `live` moves before Resume, recorded or not.
    fn interrupt(&self, live: &mut Live, why: Interruption) {
        if !live.listed() {
            return;
        }
        let change = Change::Mode {
            mode: Mode::Interrupted(why),
            at: None,
        };
        if live.record(self.disk(), vec![change.clone()]).is_err() {
            live.apply(change);
        }
        live.waits = None;
        live.stop_all();
    }

    /// Pausing once nothing is under way is paused; nothing left is ended; a
    /// discarded one with nothing to remove is gone.
    fn settle_mode(&self, inner: &mut Inner, id: &str) {
        let Some(live) = inner.find(id) else {
            return;
        };
        if !live.runs.is_empty() {
            return;
        }
        let over = !live.download.has_work();
        let next = match live.download.mode {
            Mode::Discarded => {
                if live.download.leftovers.is_empty() {
                    self.forget(inner, id);
                }
                return;
            }
            Mode::Ended => return,
            Mode::Interrupted(_) if live.download.counts.unplaced > 0 => return,
            _ if over => Mode::Ended,
            Mode::Pausing => Mode::Paused,
            _ => return,
        };
        let change = Change::Mode {
            mode: next,
            at: None,
        };
        live.waits = None;
        // Not recorded, the next start finds what a kill leaves.
        if live.record(self.disk(), vec![change.clone()]).is_err() {
            live.apply(change);
        }
    }

    fn forget(&self, inner: &mut Inner, id: &str) {
        let Some(at) = inner
            .live
            .iter()
            .position(|live| live.download.head.id == id)
        else {
            return;
        };
        let live = inner.live.remove(at);
        // Left there, the next start removes it: it says discarded.
        let _ = live.journal.remove(self.disk());
        inner.removed.push(id.to_string());
    }

    // ── Partials to remove ──────────────────────────────────────────────────

    fn clean_all(self: &Arc<Self>) {
        let ids: Vec<String> = self
            .lock()
            .live
            .iter()
            .map(|live| live.download.head.id.clone())
            .collect();
        for id in ids {
            self.clean(&id, None);
            let mut inner = self.lock();
            // Not `settle_mode`: starting the app moves no other download.
            let gone = inner.find(&id).is_some_and(|live| {
                !live.listed() && live.runs.is_empty() && live.download.leftovers.is_empty()
            });
            if gone {
                self.forget(&mut inner, &id);
            }
            self.leave(inner);
        }
    }

    /// Remove the partials `id` no longer uses: those of one item, or all.
    fn clean(&self, id: &str, only: Option<u32>) {
        let todo: Vec<(Leftover, PathBuf, Vec<String>, Option<String>)> = {
            let mut inner = self.lock();
            let Some(live) = inner.find(id) else {
                return;
            };
            let download = &live.download;
            download
                .leftovers
                .iter()
                .filter(|left| only.map_or(true, |only| only == left.item))
                // Its thread still has the file open.
                .filter(|left| !live.runs.contains_key(&left.item))
                .filter_map(|left| {
                    let folders = download.folder_of(left.item)?;
                    let cancelled = download.item(left.item).state == State::Cancelled;
                    Some((
                        left.clone(),
                        download.head.root.clone(),
                        folders.into_iter().map(str::to_string).collect(),
                        download.item(left.item).name.clone().filter(|_| cancelled),
                    ))
                })
                .collect()
        };
        for (left, root, folders, name) in todo {
            let _door = self.door.lock();
            let dir = folder_path(&root, &folders);
            // Killed between taking its name and recording it, a file cancelled
            // meanwhile is saved.
            let saved = name.filter(|name| {
                matches!(self.disk().look(&long_path(&dir.join(name))), Ok(Seen::File(Some(seen)))
                    if left.partial.id == Some(seen.id))
            });
            let gone = self.remove_partial(&left, &root, &folders);
            let mut changes = Vec::new();
            if let Some(name) = saved {
                changes.push(Change::Saved {
                    item: left.item,
                    name,
                    partial_left: false,
                });
            }
            if gone {
                changes.push(Change::Cleaned {
                    partial: left.partial.name.clone(),
                });
            }
            let mut inner = self.lock();
            if !gone && !left.told {
                inner.notices = true;
            }
            if let Some(live) = inner.find(id) {
                let _ = live.record(self.disk(), changes);
            }
        }
    }

    /// Whether nothing is left to do about a partial: removed, gone, or not the
    /// file the app created, which is left alone.
    fn remove_partial(&self, left: &Leftover, root: &Path, folders: &[String]) -> bool {
        let disk = self.disk();
        if !disk.is_folder(&long_path(root)) {
            return false;
        }
        let mut dir = root.to_path_buf();
        for folder in folders {
            dir.push(folder);
            match disk.look(&long_path(&dir)) {
                Ok(Seen::Folder) => {}
                Ok(_) => return true,
                Err(_) => return false,
            }
        }
        let Some(path) = partial_path(&dir, &left.partial.name) else {
            return true;
        };
        match disk.look(&path) {
            Ok(Seen::File(Some(seen))) if is_the_partial(seen, left.partial.id) => {
                match disk.remove(&path) {
                    Ok(()) => true,
                    Err(error) => error.kind() == io::ErrorKind::NotFound,
                }
            }
            Ok(Seen::File(None)) | Err(_) => false,
            Ok(_) => true,
        }
    }

    /// The partials that could not be removed and nobody was told of, once.
    pub fn take_notices(&self) -> Vec<Notice> {
        let mut inner = self.lock();
        inner.notices = false;
        let mut notices = Vec::new();
        for live in &mut inner.live {
            let partials: Vec<String> = live
                .download
                .leftovers
                .iter()
                .filter(|left| !left.told && !live.runs.contains_key(&left.item))
                .map(|left| left.partial.name.clone())
                .collect();
            if partials.is_empty() {
                continue;
            }
            notices.push(Notice {
                label: live.download.head.label.clone(),
                folder: live.download.head.root.display().to_string(),
                partials,
            });
            if live.record(self.disk(), vec![Change::Told]).is_err() {
                live.apply(Change::Told);
            }
        }
        notices
    }

    /// Where a download is, by its own record: the page names no folder.
    pub fn to_reveal(&self, id: &str) -> Result<Reveal, String> {
        let (root, alone) = {
            let mut inner = self.lock();
            let live = inner.find(id).filter(|live| live.listed());
            let live = live.ok_or("UNKNOWN_DOWNLOAD: it is no longer there")?;
            let root = live.download.head.root.clone();
            let alone = match live.download.items.as_slice() {
                [item] if !item.is_folder() && item.state == State::Saved => item.name.clone(),
                _ => None,
            };
            (root, alone)
        };
        if let Some(file) = alone.map(|name| root.join(name)) {
            if matches!(self.disk().look(&long_path(&file)), Ok(Seen::File(_))) {
                return Ok(Reveal::File(file));
            }
        }
        if !self.disk().is_folder(&long_path(&root)) {
            return Err(self.folder_missing());
        }
        Ok(Reveal::Folder(root))
    }

    // ── Orders ──────────────────────────────────────────────────────────────

    pub fn order(self: &Arc<Self>, id: &str, order: Order) -> Result<(), String> {
        self.order_while(id, order, |_, _| true)
    }

    /// `order`, unless `holds` is no longer true of the download, and of the days
    /// set, when it is taken.
    fn order_while(
        self: &Arc<Self>,
        id: &str,
        order: Order,
        holds: impl Fn(&Live, Option<u32>) -> bool,
    ) -> Result<(), String> {
        let at = self.world.wall();
        let resumes = matches!(order, Order::Resume | Order::Retry { .. });
        let folder_there = {
            let mut inner = self.lock();
            let live = inner.find(id).filter(|live| live.listed());
            let live = live.ok_or("UNKNOWN_DOWNLOAD: it is no longer there")?;
            let root = live.download.head.root.clone();
            drop(inner);
            !resumes || self.disk().is_folder(&long_path(&root))
        };
        let mut inner = self.lock();
        let keep_days = inner.keep_days;
        let live = inner
            .find(id)
            .filter(|live| holds(live, keep_days))
            .ok_or("UNKNOWN_DOWNLOAD: it is no longer there")?;
        let known = |items: &Option<Vec<u32>>, live: &Live| {
            let count = live.download.items.len();
            match items {
                Some(items) if items.iter().any(|item| *item as usize >= count) => {
                    Err("INVALID_ORDER: no such item".to_string())
                }
                _ => Ok(()),
            }
        };
        let mode = live.download.mode;
        let to = |mode| Change::Mode { mode, at: Some(at) };
        let mut answer = Ok(());
        match order {
            Order::Pause | Order::PauseNow => {
                if !mode.in_progress() {
                    return Err("INVALID_ORDER: it is not in progress".to_string());
                }
                self.ordered(live, vec![to(Mode::Pausing)])?;
                live.waits = None;
                if matches!(order, Order::PauseNow) {
                    live.stop_all();
                }
            }
            Order::Resume => {
                if !matches!(mode, Mode::Paused | Mode::Interrupted(_)) {
                    return Err("INVALID_ORDER: it is not paused".to_string());
                }
                if !folder_there {
                    self.interrupt(live, Interruption::FolderMissing);
                    answer = Err(self.folder_missing());
                } else {
                    // The files that could not take their names try again.
                    let unplaced = (0..live.download.items.len() as u32)
                        .filter(|item| live.download.item(*item).placement_failed())
                        .collect();
                    let retried = Change::Retried {
                        items: Some(unplaced),
                        at,
                    };
                    self.ordered(live, vec![retried, to(Mode::Running)])?;
                    live.resumed = true;
                    live.started_again.clear();
                    // At once, but no answer that brought nothing is forgotten,
                    // unless bytes came before the pause.
                    for (item, tries) in &mut live.tries {
                        let kept = live.download.item(*item).kept;
                        if kept > tries.furthest {
                            tries.furthest = kept;
                            tries.in_vain = 0;
                        }
                        tries.not_before = Duration::ZERO;
                    }
                    live.waits = None;
                    live.host_gone = false;
                }
            }
            Order::Retry { items } => {
                known(&items, live)?;
                let before = failed_items(&live.download);
                let mut changes = vec![Change::Retried { items, at }];
                if mode == Mode::Ended {
                    changes.push(to(Mode::Running));
                }
                self.ordered(live, changes)?;
                for item in before {
                    if live.download.item(item).state == State::Waiting {
                        live.retried.insert(item);
                        live.started_again.remove(&item);
                        live.tries.remove(&item);
                    }
                }
                live.host_gone = false;
                if mode == Mode::Ended && !folder_there {
                    self.interrupt(live, Interruption::FolderMissing);
                    answer = Err(self.folder_missing());
                }
            }
            Order::Cancel { items } => {
                known(&items, live)?;
                self.ordered(live, vec![Change::Cancelled { items, at }])?;
                for (item, run) in &live.runs {
                    if live.download.item(*item).state == State::Cancelled {
                        run.cancelled.store(true, Ordering::SeqCst);
                        run.stop.store(true, Ordering::SeqCst);
                    }
                }
            }
            Order::Answer { questions, answer } => {
                // An answer covers the question it was shown, not a later one.
                let items = questions
                    .iter()
                    .filter(|asked| live.questions.get(&asked.item) == Some(&asked.question))
                    .map(|asked| asked.item)
                    .collect();
                self.ordered(live, vec![Change::Answered { items, answer, at }])?;
            }
            Order::Dismiss if mode != Mode::Ended && !matches!(mode, Mode::Interrupted(_)) => {
                return Err("INVALID_ORDER: it has not ended".to_string());
            }
            Order::Dismiss | Order::Discard => {
                self.ordered(live, vec![to(Mode::Discarded)])?;
                live.stop_all();
                inner.removed.push(id.to_string());
            }
        }
        drop(inner);
        self.clean(id, None);
        let mut inner = self.lock();
        self.settle_mode(&mut inner, id);
        self.leave(inner);
        answer
    }

    /// Record an order. Refused, saying so, when it cannot be.
    fn ordered(&self, live: &mut Live, changes: Vec<Change>) -> Result<(), String> {
        live.record(self.disk(), changes)
            .map_err(|error| self.not_recorded(&error))
    }

    fn not_recorded(&self, error: &io::Error) -> String {
        let why = messages::DOWNLOAD_NOT_RECORDED.with(self.world.locale(), error);
        format!("NOT_RECORDED: {why}")
    }

    fn folder_missing(&self) -> String {
        let why = messages::DOWNLOAD_FOLDER_MISSING.text(self.world.locale());
        format!("FOLDER_MISSING: {why}")
    }

    /// Start a download; its id. Nothing is written before the plan is checked
    /// and recorded.
    pub fn start(self: &Arc<Self>, request: StartRequest) -> Result<String, String> {
        if request.items.is_empty() {
            return Err("INVALID_PLAN: nothing to download".to_string());
        }
        if request.host_id.is_empty() || !request.host_id.chars().all(|c| c.is_ascii_alphanumeric())
        {
            return Err("INVALID_HOST: not a host id".to_string());
        }
        let destination = self.destination(&request.folder_id)?;
        let counted = self.counted(&request, &destination)?;
        let head = Head {
            version: 1,
            id: format!("{}{}", downloads::random_hex(), downloads::random_hex()),
            label: request.label,
            host_id: request.host_id,
            host_name: request.host_name,
            terminal: request.terminal,
            root: destination.path.clone(),
            started: self.world.wall(),
            items: request.items,
            counted,
        };
        let id = head.id.clone();
        let download = Download::new(head.clone())?;
        let journal =
            Journal::create(&self.records, &head).map_err(|error| self.not_recorded(&error))?;
        let there = self.disk().is_folder(&long_path(&destination.path));
        if there && !destination.single {
            // Offered next time; without it, the system's folder is.
            let _ = self.save_last_folder(&destination.path);
        }
        let mut inner = self.lock();
        let mut live = Live::new(journal, download);
        if !there {
            self.interrupt(&mut live, Interruption::FolderMissing);
        }
        inner.live.push(live);
        self.settle_mode(&mut inner, &id);
        self.leave(inner);
        Ok(id)
    }

    /// What the card's count, or the save dialog, found under the plan's names.
    fn counted(
        &self,
        request: &StartRequest,
        destination: &Destination,
    ) -> Result<Vec<Counted>, String> {
        if let Some((name, seen)) = &destination.agreed {
            return Ok((request.items.len() == 1 && request.items[0].name == *name)
                .then_some(Counted {
                    item: 0,
                    answer: Some(Answer::Replace),
                    seen: Some(*seen),
                })
                .into_iter()
                .collect());
        }
        let Some(count_id) = &request.count_id else {
            return Ok(Vec::new());
        };
        let paths = plan_paths(&request.items)?;
        let inner = self.lock();
        let count = inner
            .counts
            .iter()
            .find(|count| count.id == *count_id && count.folder_id == request.folder_id)
            .ok_or("UNKNOWN_COUNT: what is there was not counted for this folder")?;
        Ok(paths
            .iter()
            .enumerate()
            .filter_map(|(index, path)| {
                count.seen.get(path).map(|seen| Counted {
                    item: index as u32,
                    answer: request.existing,
                    seen: *seen,
                })
            })
            .collect())
    }

    /// Leave every download in progress for the next start.
    pub fn interrupt_all(self: &Arc<Self>) {
        let mut inner = self.lock();
        for live in &mut inner.live {
            if live.download.mode.in_progress() {
                self.interrupt(live, Interruption::Closed);
            }
        }
        self.leave(inner);
    }

    /// Whether the record of a download in progress cannot be written now.
    pub fn progress_at_risk(&self) -> bool {
        let mut inner = self.lock();
        inner.live.iter_mut().any(|live| {
            live.download.mode.in_progress()
                && live.record(self.disk(), vec![Change::Probe]).is_err()
        })
    }

    pub fn set_settings(self: &Arc<Self>, max_concurrent: u32, keep_days: u32) {
        let mut inner = self.lock();
        inner.max_concurrent = max_concurrent.clamp(1, 3) as usize;
        inner.keep_days = Some(keep_days);
        inner.expiry_seen = None;
        self.leave(inner);
    }

    // ── Destinations ────────────────────────────────────────────────────────

    fn destination(&self, folder_id: &str) -> Result<Destination, String> {
        self.lock()
            .destinations
            .get(folder_id)
            .cloned()
            .ok_or_else(|| "UNKNOWN_FOLDER: that folder was not offered in this run".to_string())
    }

    fn offer(&self, path: PathBuf, agreed: Option<(String, Known)>, single: bool) -> Folder {
        let display = path.display().to_string();
        let folder_id = downloads::random_hex();
        let destination = Destination {
            path,
            agreed,
            single,
        };
        self.lock()
            .destinations
            .insert(folder_id.clone(), destination);
        Folder { folder_id, display }
    }

    /// The last folder used, or the system's Downloads folder when it is gone.
    pub fn offered_folder(&self) -> Option<Folder> {
        #[expect(
            clippy::disallowed_methods,
            reason = "reads the last download folder in the shell's own data folder"
        )]
        let last = std::fs::read(self.records.join(LAST_FOLDER))
            .ok()
            .and_then(|bytes| serde_json::from_slice::<PathBuf>(&bytes).ok())
            .filter(|path| self.disk().is_folder(&long_path(path)));
        let path = last.or_else(|| self.world.downloads_folder())?;
        Some(self.offer(path, None, false))
    }

    pub fn chosen_folder(&self, path: PathBuf) -> Folder {
        self.offer(path, None, false)
    }

    fn save_last_folder(&self, path: &Path) -> io::Result<()> {
        let directory = lasterm_protected_fs::open_directory(&self.records, true, 0o700)?;
        let leaf = |name: &str| lasterm_protected_fs::LeafName::new(std::ffi::OsStr::new(name));
        let temporary = leaf(&format!("{LAST_FOLDER}.{}.new", downloads::random_hex()))?;
        let bytes = serde_json::to_vec(path).map_err(io::Error::other)?;
        crate::create_owner_only_file(&directory, &temporary, &bytes)?;
        directory
            .rename(&temporary, &leaf(LAST_FOLDER)?, true)
            .inspect_err(|_| {
                let _ = directory.remove_file(&temporary);
            })
    }

    /// A save dialog opens: what the app saves from now on, it did not ask about.
    pub fn save_dialog_opened(&self) {
        self.lock().dialogs += 1;
    }

    /// The save dialog closed on `path`, or on nothing. Its own question covers
    /// the file there now, unless the app saved that one meanwhile.
    pub fn save_dialog_closed(&self, path: Option<PathBuf>) -> Option<(Folder, String)> {
        let found = path.and_then(|path| {
            // No download takes a name between this look and the list below.
            let door = self.door.lock();
            let seen = self.disk().look(&long_path(&path));
            let name = path.file_name()?.to_str()?.to_string();
            let dir = path.parent()?.to_path_buf();
            let agreed = match seen {
                Ok(Seen::File(Some(known))) if !self.lock().saved_meanwhile.contains(&known.id) => {
                    Some((name.clone(), known))
                }
                _ => None,
            };
            drop(door);
            Some((self.offer(dir, agreed, true), name))
        });
        let mut inner = self.lock();
        inner.dialogs -= 1;
        if inner.dialogs == 0 {
            inner.saved_meanwhile.clear();
        }
        found
    }

    /// What of `items` is already in a folder, each file identified: Replace
    /// will cover these very files.
    pub fn count(&self, folder_id: &str, items: &[PlanItem]) -> Result<Count, String> {
        let destination = self.destination(folder_id)?;
        let paths = plan_paths(items)?;
        // Below a folder that is not there, or that something else has, nothing is.
        let mut merged = vec![false; items.len()];
        let mut seen = HashMap::new();
        let mut count = Count {
            count_id: downloads::random_hex(),
            existing: Vec::new(),
            other_kind: Vec::new(),
        };
        for (index, (item, path)) in items.iter().zip(paths).enumerate() {
            if item.parent.is_some_and(|parent| !merged[parent as usize]) {
                continue;
            }
            let there = self
                .disk()
                .look(&long_path(&folder_path(&destination.path, &path)))
                .map_err(|error| format!("FOLDER_NOT_READ: {error}"))?;
            let folder = item.kind == Kind::Directory;
            match there {
                Seen::Nothing => {}
                Seen::Folder if folder => merged[index] = true,
                Seen::File(known @ Some(_)) if !folder => {
                    count.existing.push(index as u32);
                    seen.insert(path, known);
                }
                _ => {
                    count.other_kind.push(index as u32);
                    seen.insert(path, None);
                }
            }
        }
        let mut inner = self.lock();
        if inner.counts.len() == COUNTS_KEPT {
            inner.counts.pop_front();
        }
        inner.counts.push_back(Counting {
            id: count.count_id.clone(),
            folder_id: folder_id.to_string(),
            seen,
        });
        Ok(count)
    }

    // ── What the page is told ───────────────────────────────────────────────

    /// The whole state, for a page that just started.
    pub fn whole(&self) -> Whole {
        let mut inner = self.lock();
        let inner = &mut *inner;
        let downloads = inner
            .live
            .iter_mut()
            .filter(|live| live.listed())
            .map(|live| Listed {
                items: (0..live.download.items.len() as u32)
                    .map(|index| live.item_view(index, &mut inner.numbers))
                    .collect(),
                download: live.view(),
            })
            .collect();
        Whole {
            rev: inner.rev,
            downloads,
        }
    }

    /// Follow time: tries whose pause is over, downloads kept long enough, and
    /// what the page has not heard of.
    pub fn tick(self: &Arc<Self>) {
        self.discard_expired();
        let mut inner = self.lock();
        let update = self.update(&mut inner);
        inner.percent = percent_of(&inner);
        self.leave(inner);
        if let Some(update) = update {
            self.world.changed(&update);
        }
    }

    fn update(&self, inner: &mut Inner) -> Option<Update> {
        let mut downloads = Vec::new();
        let numbers = &mut inner.numbers;
        for live in &mut inner.live {
            let moving: Vec<u32> = live.runs.keys().copied().collect();
            let news = live.changed.download || !moving.is_empty();
            if !news || !live.listed() {
                live.changed = Changed::default();
                continue;
            }
            let mut changed = std::mem::take(&mut live.changed);
            changed.items.extend(moving);
            let items: Vec<u32> = if changed.every_item {
                (0..live.download.items.len() as u32).collect()
            } else {
                changed.items.into_iter().collect()
            };
            downloads.push(Listed {
                items: items
                    .into_iter()
                    .map(|index| live.item_view(index, numbers))
                    .collect(),
                download: live.view(),
            });
        }
        let removed = std::mem::take(&mut inner.removed);
        if downloads.is_empty() && removed.is_empty() && !inner.notices {
            return None;
        }
        inner.rev += 1;
        Some(Update {
            rev: inner.rev,
            downloads,
            removed,
            notices: std::mem::take(&mut inner.notices),
        })
    }

    /// Discard the paused and interrupted downloads whose days are over. Not
    /// while the folder of one cannot be reached: its partials are there.
    fn discard_expired(self: &Arc<Self>) {
        let now = self.world.now();
        let wall = self.world.wall();
        let is_expired = |live: &Live, keep_days: Option<u32>| {
            matches!(live.download.mode, Mode::Paused | Mode::Interrupted(_))
                && keep_days.is_some_and(|days| {
                    days > 0 && wall.saturating_sub(live.download.last) > u64::from(days) * DAY_MS
                })
        };
        let expired: Vec<(String, PathBuf)> = {
            let mut inner = self.lock();
            let keep_days = inner.keep_days;
            if keep_days.is_none_or(|days| days == 0) {
                return;
            }
            if inner
                .expiry_seen
                .is_some_and(|seen| now.saturating_sub(seen) < IDLE_TICK)
            {
                return;
            }
            inner.expiry_seen = Some(now);
            inner
                .live
                .iter()
                .filter(|live| is_expired(live, keep_days))
                .map(|live| {
                    let head = &live.download.head;
                    (head.id.clone(), head.root.clone())
                })
                .collect()
        };
        for (id, root) in expired {
            if self.disk().is_folder(&long_path(&root)) {
                // Not recorded, it is tried again at the next look; resumed
                // meanwhile, or kept longer, it stays.
                let _ = self.order_while(&id, Order::Discard, is_expired);
            }
        }
    }
}

fn failed_items(download: &Download) -> Vec<u32> {
    (0..download.items.len() as u32)
        .filter(|item| {
            matches!(
                download.item(*item).state,
                State::Failed { .. } | State::Cancelled
            )
        })
        .collect()
}

/// The path of a partial the record names in `dir`: one name, the app's own kind.
fn partial_path(dir: &Path, name: &str) -> Option<PathBuf> {
    (is_one_name(name) && name.ends_with(PARTIAL_END)).then(|| long_path(&dir.join(name)))
}

/// Each item's path below the destination, by the plan's names.
fn plan_paths(items: &[PlanItem]) -> Result<Vec<Vec<String>>, String> {
    let mut paths: Vec<Vec<String>> = Vec::with_capacity(items.len());
    for item in items {
        crate::checked_rel_path(&item.name)?;
        let mut path = match item.parent {
            None => Vec::new(),
            Some(parent) => paths
                .get(parent as usize)
                .cloned()
                .ok_or("INVALID_PLAN: a parent is no earlier folder")?,
        };
        path.push(item.name.clone());
        paths.push(path);
    }
    Ok(paths)
}

/// The unit of the time an ETag of the hub holds: `"<size>-<unit><time>"`.
fn time_unit(etag: &str) -> Option<&str> {
    // A time before 1970 has a `-` of its own.
    let time = etag.trim_matches('"').split_once('-')?.1;
    let digits = time.find(|c: char| !c.is_ascii_alphabetic())?;
    Some(&time[..digits])
}

fn report_of(inner: &Inner) -> Report {
    let mut report = Report::default();
    for live in &inner.live {
        if !live.download.mode.in_progress() {
            continue;
        }
        report.in_progress += 1;
        if matches!(live.status(), Status::Waiting | Status::Asking) {
            report.waiting += 1;
        }
    }
    report.percent = inner.percent.filter(|_| report.in_progress > 0);
    report
}

fn percent_of(inner: &Inner) -> Option<u8> {
    let mut bytes = (0, 0);
    for live in &inner.live {
        if live.download.mode.in_progress() {
            let (written, total) = live.bytes();
            bytes = (bytes.0 + written, bytes.1 + total);
        }
    }
    (bytes.1 > 0).then(|| (bytes.0 * 100 / bytes.1).min(100) as u8)
}

#[cfg(test)]
#[path = "download_engine_tests.rs"]
pub(crate) mod tests;
