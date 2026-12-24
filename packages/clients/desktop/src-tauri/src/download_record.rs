//! What one download is, and the record that keeps it (#840).
//!
//! A record is one file of the shell's own data folder: a first line, the plan,
//! then one line per change. A change is written, then applied, by the same
//! [`Download::apply`] that reads the record at the next start, so what was
//! recorded and what the shell believes cannot differ. A line cut short by the
//! end of the app is no change; any other line that cannot be read makes the
//! whole record unreadable, and it is left as it is.

use crate::download_disk::{Disk, FileId, Known};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashSet};
use std::fs::File;
use std::io;
use std::path::{Path, PathBuf};

/// The end of a record's name, and of one that is being created.
const RECORD_END: &str = ".jsonl";
const UNFINISHED_END: &str = ".new";
/// The end of every partial's name.
pub(crate) const PARTIAL_END: &str = ".lasterm-download";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Kind {
    File,
    Directory,
}

/// What to do with a name that is taken.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Answer {
    Replace,
    KeepBoth,
    Skip,
}

/// One file or folder to download.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct PlanItem {
    /// Its name here, which may differ from the host's.
    pub name: String,
    /// The folder of the plan that holds it, by its place there; none for the destination.
    pub parent: Option<u32>,
    pub kind: Kind,
    /// Its path on the host.
    pub source: String,
    /// The size read with the folders, until its opening says otherwise.
    #[serde(default)]
    pub size: Option<u64>,
}

/// What an existing name was at the count, and what was answered for it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Counted {
    pub item: u32,
    /// The answer of the card; none asks for this one.
    pub answer: Option<Answer>,
    /// The file there, for a file of the plan: the only one Replace covers.
    pub seen: Option<Known>,
}

/// The first line of a record.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Head {
    pub version: u32,
    pub id: String,
    pub label: String,
    pub host_id: String,
    pub host_name: String,
    /// The terminal it was started from.
    pub terminal: String,
    pub root: PathBuf,
    /// Milliseconds since the epoch.
    pub started: u64,
    pub items: Vec<PlanItem>,
    pub counted: Vec<Counted>,
}

/// Why a download waits for a click.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Interruption {
    /// The app closed while it was in progress.
    Closed,
    /// Its destination folder is not there.
    FolderMissing,
    /// It had ended, but for files that could not be saved under their names.
    NotPlaced,
    /// Its record could not be written.
    NotRecorded,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Mode {
    Running,
    Pausing,
    Paused,
    Interrupted(Interruption),
    Ended,
    /// Only its partials that could not be removed are left of it.
    Discarded,
}

impl Mode {
    /// Not waiting for a click: what quitting would stop.
    pub fn in_progress(self) -> bool {
        matches!(self, Mode::Running | Mode::Pausing)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum State {
    /// To create, to fetch or to place.
    Waiting,
    /// Its name is taken, and nobody said what to do.
    Asking {
        seen: Option<Known>,
    },
    Saved,
    Skipped,
    Cancelled,
    Failed {
        reason: String,
        code: Option<String>,
        /// Fetched whole, only its placement failed: the partial is kept.
        placement: bool,
    },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Partial {
    pub name: String,
    /// None until the file was created.
    pub id: Option<FileId>,
}

/// A partial to remove, whatever became of its download.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Leftover {
    pub item: u32,
    pub partial: Partial,
    /// The person was told that it could not be removed.
    pub told: bool,
}

/// What the record says of one item.
#[derive(Clone, Debug)]
pub(crate) struct Item {
    pub plan: PlanItem,
    pub state: State,
    pub answer: Option<Answer>,
    /// The file Replace covers.
    pub agreed: Option<Known>,
    pub partial: Option<Partial>,
    /// The version of the host's file last seen, kept when its partial goes.
    pub etag: Option<String>,
    pub total: Option<u64>,
    /// The bytes of that version known to be in the partial.
    pub kept: u64,
    /// The name it is about to take, or has.
    pub name: Option<String>,
}

impl Item {
    pub fn is_folder(&self) -> bool {
        self.plan.kind == Kind::Directory
    }

    /// Fetched to its last byte: only its name is left to take.
    pub fn is_whole(&self) -> bool {
        self.partial.as_ref().is_some_and(|it| it.id.is_some()) && self.total == Some(self.kept)
    }

    pub fn placement_failed(&self) -> bool {
        matches!(
            self.state,
            State::Failed {
                placement: true,
                ..
            }
        )
    }
}

/// One line of a record. `at` is the wall clock, in milliseconds.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "do")]
pub(crate) enum Change {
    /// `at` when a person ordered it.
    Mode {
        mode: Mode,
        at: Option<u64>,
    },
    /// The partial an item is about to be given.
    Partial {
        item: u32,
        name: String,
    },
    Created {
        item: u32,
        id: FileId,
    },
    /// The partial holds nothing yet of this version.
    FromZero {
        item: u32,
        etag: String,
        total: u64,
    },
    Kept {
        item: u32,
        bytes: u64,
        at: u64,
    },
    /// The partial is no longer used, and is to remove.
    Abandoned {
        item: u32,
    },
    /// The name an item is about to take.
    Placing {
        item: u32,
        name: String,
    },
    Saved {
        item: u32,
        name: String,
        /// The partial's name is still there, for the same file.
        partial_left: bool,
    },
    Asking {
        item: u32,
        seen: Option<Known>,
    },
    Answered {
        items: Vec<u32>,
        answer: Answer,
        at: u64,
    },
    Failed {
        item: u32,
        reason: String,
        code: Option<String>,
        placement: bool,
    },
    Skipped {
        item: u32,
    },
    /// None is every item.
    Cancelled {
        items: Option<Vec<u32>>,
        at: u64,
    },
    Retried {
        items: Option<Vec<u32>>,
        at: u64,
    },
    /// This partial is gone, or is not the app's.
    Cleaned {
        partial: String,
    },
    /// The person was told of every partial left.
    Told,
    /// Nothing: whether the record can be written.
    Probe,
}

/// How many items are in each state.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
pub(crate) struct Counts {
    pub waiting: u32,
    pub asking: u32,
    pub saved: u32,
    pub skipped: u32,
    pub cancelled: u32,
    pub failed: u32,
    /// Of the failed, the ones kept whole that could not take their names.
    pub unplaced: u32,
}

impl Counts {
    fn of(&mut self, state: &State) -> &mut u32 {
        match state {
            State::Waiting => &mut self.waiting,
            State::Asking { .. } => &mut self.asking,
            State::Saved => &mut self.saved,
            State::Skipped => &mut self.skipped,
            State::Cancelled => &mut self.cancelled,
            State::Failed { .. } => &mut self.failed,
        }
    }
}

pub(crate) struct Download {
    pub head: Head,
    pub items: Vec<Item>,
    pub counts: Counts,
    children: Vec<Vec<u32>>,
    /// The plan's names, by folder and without regard to case.
    names: HashSet<(Option<u32>, String)>,
    pub mode: Mode,
    /// The last byte received or order given, in milliseconds.
    pub last: u64,
    pub leftovers: Vec<Leftover>,
    /// The items that wait and whose folder is there, in the plan's order.
    pub ready: BTreeSet<u32>,
}

/// One name, which leaves no folder and which this system can hold as such.
pub(crate) fn is_one_name(name: &str) -> bool {
    crate::checked_rel_path(name).is_ok()
}

impl Download {
    /// None when the plan does not hold together: a name that is no single
    /// name, or a parent that is no earlier folder.
    pub fn new(head: Head) -> Result<Self, String> {
        let mut children = vec![Vec::new(); head.items.len()];
        for (index, item) in head.items.iter().enumerate() {
            crate::checked_rel_path(&item.name)?;
            if let Some(parent) = item.parent {
                let holds = (parent as usize) < index
                    && head.items[parent as usize].kind == Kind::Directory;
                if !holds {
                    return Err("INVALID_PLAN: a parent is no earlier folder".to_string());
                }
                children[parent as usize].push(index as u32);
            }
        }
        let mut download = Self {
            items: head
                .items
                .iter()
                .map(|plan| Item {
                    plan: plan.clone(),
                    state: State::Waiting,
                    answer: None,
                    agreed: None,
                    partial: None,
                    etag: None,
                    total: None,
                    kept: 0,
                    name: None,
                })
                .collect(),
            counts: Counts {
                waiting: head.items.len() as u32,
                ..Counts::default()
            },
            children,
            names: head
                .items
                .iter()
                .map(|item| (item.parent, item.name.to_lowercase()))
                .collect(),
            mode: Mode::Running,
            last: head.started,
            leftovers: Vec::new(),
            ready: BTreeSet::new(),
            head,
        };
        for index in 0..download.items.len() as u32 {
            download.follow_readiness(index);
        }
        for counted in download.head.counted.clone() {
            download.check_index(counted.item)?;
            let folder = download.item(counted.item).is_folder();
            match counted.answer {
                Some(Answer::Skip) => download.skip(counted.item),
                // A name the other kind has is asked about, never replaced.
                Some(Answer::Replace) if counted.seen.is_some() && !folder => {
                    let item = &mut download.items[counted.item as usize];
                    item.answer = Some(Answer::Replace);
                    item.agreed = counted.seen;
                }
                Some(Answer::KeepBoth) => {
                    download.items[counted.item as usize].answer = Some(Answer::KeepBoth);
                }
                None | Some(Answer::Replace) => {
                    let seen = counted.seen.filter(|_| !folder);
                    download.set_state(counted.item, State::Asking { seen });
                }
            }
        }
        Ok(download)
    }

    fn check_index(&self, item: u32) -> Result<(), String> {
        if (item as usize) < self.items.len() {
            Ok(())
        } else {
            Err("INVALID_PLAN: no such item".to_string())
        }
    }

    pub fn item(&self, index: u32) -> &Item {
        &self.items[index as usize]
    }

    fn follow_readiness(&mut self, index: u32) {
        let item = self.item(index);
        let folder_there = item
            .plan
            .parent
            .map_or(true, |parent| self.item(parent).state == State::Saved);
        if item.state == State::Waiting && folder_there {
            self.ready.insert(index);
        } else {
            self.ready.remove(&index);
        }
    }

    fn set_state(&mut self, index: u32, state: State) {
        let created = state == State::Saved && self.item(index).is_folder();
        let unplaced = |item: &Item| u32::from(item.placement_failed());
        let item = &mut self.items[index as usize];
        *self.counts.of(&item.state) -= 1;
        self.counts.unplaced -= unplaced(item);
        item.state = state;
        *self.counts.of(&item.state) += 1;
        self.counts.unplaced += unplaced(item);
        self.follow_readiness(index);
        if created {
            for child in self.children[index as usize].clone() {
                self.follow_readiness(child);
            }
        }
    }

    /// `index` and everything below it.
    fn with_descendants(&self, index: u32) -> Vec<u32> {
        let mut all = vec![index];
        let mut at = 0;
        while at < all.len() {
            all.extend(&self.children[all[at] as usize]);
            at += 1;
        }
        all
    }

    /// The partial of `index` is no longer its own, and is to remove.
    fn let_partial_go(&mut self, index: u32) {
        let item = &mut self.items[index as usize];
        item.kept = 0;
        item.total = None;
        if let Some(partial) = item.partial.take() {
            self.leftovers.push(Leftover {
                item: index,
                partial,
                told: false,
            });
        }
    }

    fn skip(&mut self, index: u32) {
        for index in self.with_descendants(index) {
            if self.item(index).state != State::Saved {
                self.let_partial_go(index);
                self.set_state(index, State::Skipped);
            }
        }
    }

    fn selected(&self, items: Option<&Vec<u32>>) -> BTreeSet<u32> {
        match items {
            None => (0..self.items.len() as u32).collect(),
            Some(items) => {
                let mut selected = BTreeSet::new();
                for item in items {
                    if !selected.contains(item) {
                        selected.extend(self.with_descendants(*item));
                    }
                }
                selected
            }
        }
    }

    fn check(&self, change: &Change) -> Result<(), String> {
        match change {
            Change::Mode { .. } | Change::Cleaned { .. } | Change::Told | Change::Probe => Ok(()),
            Change::Partial { item, .. }
            | Change::Created { item, .. }
            | Change::FromZero { item, .. }
            | Change::Kept { item, .. }
            | Change::Abandoned { item }
            | Change::Asking { item, .. }
            | Change::Failed { item, .. }
            | Change::Skipped { item } => self.check_index(*item),
            // What is below a folder goes under the name it took.
            Change::Placing { item, name } | Change::Saved { item, name, .. } => {
                crate::checked_rel_path(name)?;
                self.check_index(*item)
            }
            Change::Answered { items, .. } => {
                items.iter().try_for_each(|item| self.check_index(*item))
            }
            Change::Cancelled { items, .. } | Change::Retried { items, .. } => items
                .iter()
                .flatten()
                .try_for_each(|item| self.check_index(*item)),
        }
    }

    pub fn apply(&mut self, change: Change) {
        match change {
            Change::Mode { mode, at } => {
                self.mode = mode;
                self.last = at.unwrap_or(self.last);
                if mode == Mode::Discarded {
                    for index in 0..self.items.len() as u32 {
                        self.let_partial_go(index);
                    }
                }
            }
            Change::Partial { item, name } => {
                self.items[item as usize].partial = Some(Partial { name, id: None });
                self.items[item as usize].kept = 0;
            }
            Change::Created { item, id } => {
                if let Some(partial) = &mut self.items[item as usize].partial {
                    partial.id = Some(id);
                }
            }
            Change::FromZero { item, etag, total } => {
                let item = &mut self.items[item as usize];
                item.etag = Some(etag);
                item.total = Some(total);
                item.kept = 0;
            }
            Change::Kept { item, bytes, at } => {
                self.items[item as usize].kept = bytes;
                self.last = at;
            }
            Change::Abandoned { item } => self.let_partial_go(item),
            Change::Placing { item, name } => self.items[item as usize].name = Some(name),
            Change::Saved {
                item,
                name,
                partial_left,
            } => {
                let total = self.item(item).total.or(self.item(item).plan.size);
                if partial_left {
                    self.let_partial_go(item);
                } else {
                    self.items[item as usize].partial = None;
                }
                let saved = &mut self.items[item as usize];
                saved.name = Some(name);
                saved.total = total;
                saved.kept = total.unwrap_or(0);
                self.set_state(item, State::Saved);
            }
            Change::Asking { item, seen } => {
                self.items[item as usize].answer = None;
                self.items[item as usize].agreed = None;
                self.set_state(item, State::Asking { seen });
            }
            Change::Answered { items, answer, at } => {
                self.last = at;
                for index in items {
                    let State::Asking { seen } = self.item(index).state else {
                        continue;
                    };
                    match answer {
                        Answer::Skip => self.skip(index),
                        // Only a file seen as such can be replaced.
                        Answer::Replace if seen.is_none() => {}
                        Answer::Replace | Answer::KeepBoth => {
                            let item = &mut self.items[index as usize];
                            item.answer = Some(answer);
                            item.agreed = seen.filter(|_| answer == Answer::Replace);
                            self.set_state(index, State::Waiting);
                        }
                    }
                }
            }
            Change::Failed {
                item,
                reason,
                code,
                placement,
            } => {
                for index in self.with_descendants(item) {
                    let left = matches!(
                        self.item(index).state,
                        State::Waiting | State::Asking { .. }
                    );
                    if index != item && !left {
                        continue;
                    }
                    if !placement {
                        self.let_partial_go(index);
                    }
                    let failed = State::Failed {
                        reason: reason.clone(),
                        code: code.clone(),
                        placement,
                    };
                    self.set_state(index, failed);
                }
            }
            Change::Skipped { item } => self.skip(item),
            Change::Cancelled { items, at } => {
                self.last = at;
                for index in self.selected(items.as_ref()) {
                    let stops = matches!(
                        self.item(index).state,
                        State::Waiting | State::Asking { .. }
                    ) || self.item(index).placement_failed();
                    if stops {
                        self.let_partial_go(index);
                        self.set_state(index, State::Cancelled);
                    }
                }
            }
            Change::Retried { items, at } => {
                self.last = at;
                // What was cancelled is left alone, unless it is named itself or a
                // folder that what goes again is in.
                let named: BTreeSet<u32> = items.iter().flatten().copied().collect();
                let mut selected = self.selected(items.as_ref());
                selected.retain(|index| match self.item(*index).state {
                    State::Failed { .. } => true,
                    State::Cancelled => named.contains(index),
                    _ => false,
                });
                // What a folder holds needs that folder.
                for index in selected.clone() {
                    let mut parent = self.item(index).plan.parent;
                    while let Some(folder) = parent.filter(|folder| selected.insert(*folder)) {
                        parent = self.item(folder).plan.parent;
                    }
                }
                for index in selected {
                    if matches!(
                        self.item(index).state,
                        State::Failed { .. } | State::Cancelled
                    ) {
                        self.set_state(index, State::Waiting);
                    }
                }
            }
            Change::Cleaned { partial } => self
                .leftovers
                .retain(|leftover| leftover.partial.name != partial),
            Change::Told => {
                for leftover in &mut self.leftovers {
                    leftover.told = true;
                }
            }
            Change::Probe => {}
        }
    }

    /// The folder `index` goes in, below the destination: each name as it was
    /// taken here. None while a folder above has no name yet.
    pub fn folder_of(&self, index: u32) -> Option<Vec<&str>> {
        let mut names = Vec::new();
        let mut parent = self.item(index).plan.parent;
        while let Some(folder) = parent {
            names.push(self.item(folder).name.as_deref()?);
            parent = self.item(folder).plan.parent;
        }
        names.reverse();
        Some(names)
    }

    /// Whether an item of the plan has `name` in the folder of `index`.
    pub fn plan_has(&self, index: u32, name: &str) -> bool {
        self.names
            .contains(&(self.item(index).plan.parent, name.to_lowercase()))
    }

    /// Whether anything is left that an order, an answer or time can move on.
    pub fn has_work(&self) -> bool {
        self.counts.waiting + self.counts.asking > 0
    }
}

/// The open record of one download.
pub(crate) struct Journal {
    file: File,
    path: PathBuf,
    /// Its length up to its last whole line.
    length: u64,
}

impl Journal {
    /// A new record, under its name only once its plan is whole on the disk.
    pub fn create(folder: &Path, head: &Head) -> io::Result<Self> {
        let directory = lasterm_protected_fs::open_directory(folder, true, 0o700)?;
        let leaf = |end: &str| {
            lasterm_protected_fs::LeafName::new(std::ffi::OsStr::new(&format!("{}{end}", head.id)))
        };
        let mut line = serde_json::to_vec(head).map_err(io::Error::other)?;
        line.push(b'\n');
        let unfinished = leaf(UNFINISHED_END)?;
        crate::create_owner_only_file(&directory, &unfinished, &line)?;
        if let Err(error) = directory.rename(&unfinished, &leaf(RECORD_END)?, true) {
            let _ = directory.remove_file(&unfinished);
            return Err(error);
        }
        let path = folder.join(format!("{}{RECORD_END}", head.id));
        Ok(Self {
            file: open_record(&path)?,
            path,
            length: line.len() as u64,
        })
    }

    /// The download `path` records, or None when it cannot be read.
    pub fn load(path: &Path) -> Option<(Self, Download)> {
        #[expect(
            clippy::disallowed_methods,
            reason = "reads a download's record in the shell's own data folder"
        )]
        let bytes = std::fs::read(path).ok()?;
        let length = bytes.iter().rposition(|byte| *byte == b'\n')? + 1;
        let mut lines = bytes[..length - 1].split(|byte| *byte == b'\n');
        let head: Head = serde_json::from_slice(lines.next()?).ok()?;
        if head.version != 1 || path.file_stem()?.to_str()? != head.id {
            return None;
        }
        let mut download = Download::new(head).ok()?;
        for line in lines {
            let changes: Vec<Change> = if line.starts_with(b"[") {
                serde_json::from_slice(line).ok()?
            } else {
                vec![serde_json::from_slice(line).ok()?]
            };
            for change in changes {
                download.check(&change).ok()?;
                download.apply(change);
            }
        }
        let journal = Self {
            file: open_record(path).ok()?,
            path: path.to_path_buf(),
            length: length as u64,
        };
        Some((journal, download))
    }

    /// Write `changes` as one line: after an error or a kill midway, a start
    /// finds all of them or none.
    pub fn write(&mut self, disk: &dyn Disk, changes: &[Change]) -> io::Result<()> {
        let mut line = match changes {
            [change] => serde_json::to_vec(change),
            changes => serde_json::to_vec(changes),
        }
        .map_err(io::Error::other)?;
        line.push(b'\n');
        disk.add_line(&mut self.file, self.length, &line)?;
        self.length += line.len() as u64;
        Ok(())
    }

    /// Forget the download: nothing of it is left to act on.
    pub fn remove(self, disk: &dyn Disk) -> io::Result<()> {
        let Self { file, path, .. } = self;
        drop(file);
        disk.remove(&path)
    }
}

#[expect(
    clippy::disallowed_methods,
    reason = "opens a download's record in the shell's own data folder"
)]
fn open_record(path: &Path) -> io::Result<File> {
    std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(path)
}

/// The records of `folder`. One whose creation was cut short is removed: its
/// download never started.
#[expect(
    clippy::disallowed_methods,
    reason = "lists the downloads' records in the shell's own data folder"
)]
pub(crate) fn records_in(folder: &Path) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(folder) else {
        return Vec::new();
    };
    let mut records = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.ends_with(RECORD_END) {
            records.push(entry.path());
        } else if name.ends_with(UNFINISHED_END) {
            let _ = std::fs::remove_file(entry.path());
        }
    }
    records.sort();
    records
}
