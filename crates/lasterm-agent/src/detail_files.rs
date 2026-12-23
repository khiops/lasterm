//! The files detailed logging goes to (#1339): JSON Lines, in the logs folder,
//! bounded in bytes over every agent that writes there.
//!
//! A file is `agent-detail.<UTC time>.<pid>.<number>.jsonl`. No file is ever
//! renamed, and nothing else in the folder is counted or deleted.
//!
//! **The bound holds across programs without a lock per line.** A program makes
//! room, and creates its file, under the folder's lock
//! (`agent-detail.lock`), and reserves the most that file may take. A file being
//! written therefore counts for `file_bytes` whatever it holds, a finished one
//! for its size, and two programs never count on the same bytes.
//!
//! **What says a file is being written** is the kernel, so that a crash finishes
//! it: on Unix the writer holds an exclusive `flock` on it; on Windows it opened
//! it sharing reads only, so that no other program can open it to write or
//! delete it. A file is deleted only once opened, seen to be regular and still
//! the one its name gives, and shown to be finished. Whatever cannot be shown
//! counts as being written, and stays.

use std::fs::File;
use std::io::{self, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

/// What the files of one kind take in a folder, over all the programs writing
/// there.
pub(crate) const FOLDER_BYTES: u64 = 48_000_000;

/// The most one file takes: the step the oldest detail goes by.
pub(crate) const FILE_BYTES: u64 = 1_000_000;

const PREFIX: &str = "agent-detail.";
const SUFFIX: &str = ".jsonl";
const LOCK_FILE: &str = "agent-detail.lock";

/// Where detail lines go. A trait only so that a test can stand a write that
/// never returns in for the files.
pub(crate) trait Sink: Send {
    /// Write one whole line, its line feed included, or none of it.
    fn write_line(&mut self, line: &[u8]) -> io::Result<()>;
    /// Recording ended: nothing more goes to the current file.
    fn close(&mut self);
}

pub(crate) struct DetailFiles {
    dir: PathBuf,
    folder_bytes: u64,
    file_bytes: u64,
    current: Option<Current>,
    /// The number the next file of this process takes.
    next_number: u64,
    now: Box<dyn Fn() -> SystemTime + Send>,
    /// Stands for a deletion the system refuses.
    #[cfg(test)]
    refuse_deletion: bool,
}

/// The file being written. Closing it is what finishes it.
struct Current {
    file: File,
    /// The bytes of whole lines it holds.
    written: u64,
}

impl DetailFiles {
    pub(crate) fn new(dir: PathBuf) -> Self {
        Self::with_bounds(dir, FOLDER_BYTES, FILE_BYTES, Box::new(SystemTime::now))
    }

    fn with_bounds(
        dir: PathBuf,
        folder_bytes: u64,
        file_bytes: u64,
        now: Box<dyn Fn() -> SystemTime + Send>,
    ) -> Self {
        Self {
            dir,
            folder_bytes,
            file_bytes,
            current: None,
            next_number: 1,
            now,
            #[cfg(test)]
            refuse_deletion: false,
        }
    }

    /// Make room for one more file, and create it.
    fn create(&mut self) -> io::Result<Current> {
        create_private_dir(&self.dir)?;
        // Held until this returns. Waiting for it has no bound of its own: this
        // runs on the detail's own thread, which nothing waits for.
        let folder = open_lock_file(&self.dir.join(LOCK_FILE))?;
        folder.lock()?;

        let files = self.files()?;
        self.make_room(&files)?;

        // Later than every file there, so that a clock set back does not make
        // it the oldest.
        let latest = files.last().map_or(0, |file| file.time);
        let time = utc_digits((self.now)()).max(next_digits(latest));
        if time <= latest || time > 99_999_999_999_999_999 {
            return Err(io::Error::other("no later file name is left"));
        }
        let name = file_name(time, std::process::id(), self.next_number);
        self.next_number += 1;
        let file = create_for_writing(&self.dir.join(name))?;
        Ok(Current { file, written: 0 })
    }

    /// Delete the oldest finished files until a whole file fits. When the files
    /// being written leave no room for it, nothing is deleted; one that cannot be
    /// deleted is passed over.
    fn make_room(&self, files: &[Found]) -> io::Result<()> {
        let Some(allowed) = self.folder_bytes.checked_sub(self.file_bytes) else {
            return Err(no_room());
        };
        let mut finished = Vec::new();
        let mut held = 0;
        let mut total = 0;
        for file in files {
            let path = self.dir.join(&file.name);
            match finished_size(&path) {
                Some(size) => {
                    total += size;
                    finished.push((path, size));
                }
                None => {
                    let size = file.size.max(self.file_bytes);
                    total += size;
                    held += size;
                }
            }
        }
        if held > allowed {
            return Err(no_room());
        }
        for (path, size) in finished {
            if total <= allowed {
                break;
            }
            if self.delete(&path).is_ok() {
                total -= size;
            }
        }
        if total > allowed {
            return Err(no_room());
        }
        Ok(())
    }

    fn delete(&self, path: &Path) -> io::Result<()> {
        #[cfg(test)]
        if self.refuse_deletion {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        delete_finished(path)
    }

    /// The detail files of the folder, oldest first: regular files bearing
    /// exactly such a name. A link or a directory bearing one is not ours.
    fn files(&self) -> io::Result<Vec<Found>> {
        let mut found = Vec::new();
        for entry in std::fs::read_dir(&self.dir)? {
            let entry = entry?;
            let Ok(name) = entry.file_name().into_string() else {
                continue;
            };
            let Some(time) = time_in_name(&name) else {
                continue;
            };
            // Gone since it was listed: a person deleted it.
            let metadata = match std::fs::symlink_metadata(entry.path()) {
                Ok(metadata) => metadata,
                Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
                Err(error) => return Err(error),
            };
            if metadata.is_file() {
                found.push(Found {
                    time,
                    name,
                    size: metadata.len(),
                });
            }
        }
        found.sort_by(|a, b| (a.time, &a.name).cmp(&(b.time, &b.name)));
        Ok(found)
    }
}

impl Sink for DetailFiles {
    fn write_line(&mut self, line: &[u8]) -> io::Result<()> {
        let size = line.len() as u64;
        if size > self.file_bytes {
            return Err(no_room());
        }
        if self
            .current
            .as_ref()
            .is_some_and(|current| current.written + size > self.file_bytes || current.is_gone())
        {
            self.current = None;
        }
        let mut current = match self.current.take() {
            Some(current) => current,
            None => self.create()?,
        };
        if let Err(error) = current.file.write_all(line) {
            // Part of the line may be there: only whole lines stay. A file that
            // cannot be cut back is finished as it is, and the next line starts
            // another.
            let cut = current
                .file
                .set_len(current.written)
                .and_then(|()| current.file.seek(SeekFrom::Start(current.written)));
            if cut.is_ok() {
                self.current = Some(current);
            }
            return Err(error);
        }
        current.written += size;
        self.current = Some(current);
        Ok(())
    }

    fn close(&mut self) {
        self.current = None;
    }
}

impl Current {
    /// A person deleted the file: what is written to it now is lost. Windows
    /// refuses such a deletion while the file is open.
    fn is_gone(&self) -> bool {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            self.file
                .metadata()
                .is_ok_and(|metadata| metadata.nlink() == 0)
        }
        #[cfg(not(unix))]
        false
    }
}

/// A detail file of the folder.
struct Found {
    /// The time in its name, as the number its digits make.
    time: u64,
    name: String,
    size: u64,
}

fn no_room() -> io::Error {
    io::Error::new(
        io::ErrorKind::StorageFull,
        "no room left for detailed logging",
    )
}

/// `agent-detail.YYYYMMDDTHHMMSSmmmZ.<pid>.<number>.jsonl`.
fn file_name(time: u64, pid: u32, number: u64) -> String {
    let digits = format!("{time:017}");
    let (day, hour) = digits.split_at(8);
    format!("{PREFIX}{day}T{hour}Z.{pid}.{number}{SUFFIX}")
}

/// The time in a detail file's name, or `None` for any other name.
fn time_in_name(name: &str) -> Option<u64> {
    let digits = |text: &str| !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit());
    let mut parts = name
        .strip_prefix(PREFIX)?
        .strip_suffix(SUFFIX)?
        .splitn(3, '.');
    let (time, pid, number) = (parts.next()?, parts.next()?, parts.next()?);
    let (day, hour) = time.strip_suffix('Z')?.split_once('T')?;
    let shaped =
        day.len() == 8 && hour.len() == 9 && [day, hour, pid, number].map(digits) == [true; 4];
    if !shaped {
        return None;
    }
    format!("{day}{hour}").parse().ok()
}

/// Whether `name` is a detail file's.
pub(crate) fn is_detail_file(name: &str) -> bool {
    time_in_name(name).is_some()
}

/// A moment in UTC as the digits of a file name: `YYYYMMDDHHMMSSmmm`.
fn utc_digits(moment: SystemTime) -> u64 {
    crate::handler::iso(moment)
        .bytes()
        .filter(u8::is_ascii_digit)
        .fold(0, |number, digit| number * 10 + u64::from(digit - b'0'))
}

/// The digits of the millisecond after `digits`, a time of its own: after
/// `…5959999` comes the next hour, not a sixtieth second.
fn next_digits(digits: u64) -> u64 {
    let part = |unit: u64, size: u64| digits / unit % size;
    let (year, month, day) = (
        part(10_000_000_000_000, 10_000),
        part(100_000_000_000, 100),
        part(1_000_000_000, 100),
    );
    // Days since 1970, in years that start in March so that a leap day is last.
    let (year, month) = if month > 2 {
        (year, month - 3)
    } else {
        (year.saturating_sub(1), month + 9)
    };
    let days = (year * 365 + year / 4 - year / 100 + year / 400 + (153 * month + 2) / 5 + day)
        .saturating_sub(719_469);
    let seconds =
        ((days * 24 + part(10_000_000, 100)) * 60 + part(100_000, 100)) * 60 + part(1_000, 100);
    utc_digits(SystemTime::UNIX_EPOCH + Duration::from_millis(seconds * 1000 + part(1, 1_000) + 1))
}

/// Create the folder where it is missing, for this account alone.
fn create_private_dir(dir: &Path) -> io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(dir)
}

fn open_lock_file(path: &Path) -> io::Result<File> {
    let mut options = File::options();
    options.write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    options.open(path)
}

#[cfg(unix)]
fn create_for_writing(path: &Path) -> io::Result<File> {
    use std::os::unix::fs::OpenOptionsExt;
    let file = File::options()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)?;
    // Without it, another program would take this file for a finished one.
    if let Err(error) = file.try_lock() {
        let _ = std::fs::remove_file(path);
        return Err(error.into());
    }
    Ok(file)
}

#[cfg(windows)]
fn create_for_writing(path: &Path) -> io::Result<File> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ;
    File::options()
        .write(true)
        .create_new(true)
        .share_mode(FILE_SHARE_READ)
        .open(path)
}

/// Open a detail file that no program is writing, as the file its name gives.
#[cfg(unix)]
fn open_finished(path: &Path) -> io::Result<File> {
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    let file = File::options()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    file.try_lock()?;
    let opened = file.metadata()?;
    let named = std::fs::symlink_metadata(path)?;
    if !opened.is_file() || (opened.dev(), opened.ino()) != (named.dev(), named.ino()) {
        return Err(io::Error::other("not the regular file its name gave"));
    }
    Ok(file)
}

#[cfg(windows)]
fn open_finished(path: &Path) -> io::Result<File> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{
        DELETE, FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE,
        FILE_SHARE_READ,
    };
    // Refused while a program writes it: its writer shares reads only.
    let file = File::options()
        .access_mode(DELETE | FILE_READ_ATTRIBUTES)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_DELETE)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    if !file.metadata()?.is_file() {
        return Err(io::Error::other("not a regular file"));
    }
    Ok(file)
}

/// The size of a finished detail file; `None` for one being written, or that
/// cannot be shown to be finished.
fn finished_size(path: &Path) -> Option<u64> {
    let file = open_finished(path).ok()?;
    file.metadata().ok().map(|metadata| metadata.len())
}

#[cfg(unix)]
fn delete_finished(path: &Path) -> io::Result<()> {
    let _file = open_finished(path)?;
    std::fs::remove_file(path)
}

/// Deleted through the handle that showed it finished: no other file can have
/// taken its name in between.
#[cfg(windows)]
fn delete_finished(path: &Path) -> io::Result<()> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        FileDispositionInfoEx, SetFileInformationByHandle, FILE_DISPOSITION_FLAG_DELETE,
        FILE_DISPOSITION_FLAG_POSIX_SEMANTICS, FILE_DISPOSITION_INFO_EX,
    };
    let file = open_finished(path)?;
    let information = FILE_DISPOSITION_INFO_EX {
        Flags: FILE_DISPOSITION_FLAG_DELETE | FILE_DISPOSITION_FLAG_POSIX_SEMANTICS,
    };
    // SAFETY: the handle is open for the whole call, and the pointer and size
    // are those of a structure of the class asked for.
    let done = unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle(),
            FileDispositionInfoEx,
            std::ptr::from_ref(&information).cast(),
            std::mem::size_of::<FILE_DISPOSITION_INFO_EX>() as u32,
        )
    };
    if done == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Arc;

    /// Files of 1,000 bytes, four of them: a line of 100 bytes is ten to a file.
    const FOLDER: u64 = 4_000;
    const FILE: u64 = 1_000;

    /// 2026-12-23T12:00:00Z.
    const NOON: u64 = 1_798_000_000 - 1_798_000_000 % 86_400 + 43_200;

    struct TestDir(PathBuf);

    impl TestDir {
        fn new(label: &str) -> Self {
            let dir = std::env::temp_dir()
                .join(format!("lasterm-detail-{label}-{}", ulid::Ulid::generate()));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn write(&self, name: &str, size: usize) {
            std::fs::write(self.0.join(name), vec![b'o'; size]).unwrap();
        }

        fn names(&self) -> Vec<String> {
            let mut names: Vec<String> = std::fs::read_dir(&self.0)
                .unwrap()
                .map(|entry| entry.unwrap().file_name().into_string().unwrap())
                .collect();
            names.sort();
            names
        }

        fn detail_names(&self) -> Vec<String> {
            let mut names = self.names();
            names.retain(|name| time_in_name(name).is_some());
            names
        }

        fn total(&self) -> u64 {
            let names = self.detail_names();
            // Gone since it was listed: another writer of the test deleted it.
            let sizes = names
                .iter()
                .filter_map(|name| std::fs::metadata(self.0.join(name)).ok());
            sizes.map(|metadata| metadata.len()).sum()
        }

        fn text(&self) -> String {
            let names = self.detail_names();
            names
                .iter()
                .map(|name| std::fs::read_to_string(self.0.join(name)).unwrap())
                .collect()
        }

        /// What the regular files hold, a link's target left out.
        fn text_of_files(&self) -> String {
            let mut names = self.detail_names();
            names.retain(|name| {
                std::fs::symlink_metadata(self.0.join(name)).is_ok_and(|found| found.is_file())
            });
            names
                .iter()
                .map(|name| std::fs::read_to_string(self.0.join(name)).unwrap())
                .collect()
        }

        fn files(&self) -> DetailFiles {
            self.files_at(Arc::new(AtomicU64::new(NOON)))
        }

        fn files_at(&self, clock: Arc<AtomicU64>) -> DetailFiles {
            let now =
                move || SystemTime::UNIX_EPOCH + Duration::from_secs(clock.load(Ordering::Relaxed));
            DetailFiles::with_bounds(self.0.clone(), FOLDER, FILE, Box::new(now))
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// A line of 100 bytes that says `number`.
    fn line(number: usize) -> Vec<u8> {
        format!("{:<99}\n", format!("line-{number:04};")).into_bytes()
    }

    fn named(day: u32, number: u32) -> String {
        format!("agent-detail.202001{day:02}T000000000Z.1.{number}.jsonl")
    }

    #[test]
    fn only_a_detail_file_name_carries_a_time() {
        assert_eq!(
            time_in_name("agent-detail.20261222T120000123Z.4711.12.jsonl"),
            Some(20_261_222_120_000_123)
        );
        assert_eq!(
            file_name(20_261_222_120_000_123, 4711, 12),
            "agent-detail.20261222T120000123Z.4711.12.jsonl"
        );
        for other in [
            "agent-detail.notes.jsonl",
            "agent-detail.20261222T120000123Z.4711.jsonl",
            "agent-detail.20261222T120000123Z.4711.12.13.jsonl",
            "agent-detail.20261222T120000123Z..12.jsonl",
            "agent-detail.20261222T120000123Z.4711.12.jsonl.old",
            "agent-detail.20261222T120000Z.4711.12.jsonl",
            "agent-detail.20261222120000123Z.4711.12.jsonl",
            "agent-detail.20261222T12000012xZ.4711.12.jsonl",
            "agent-detail.20261222T120000123Z.+471.12.jsonl",
            "agent-detail.lock",
            "hub-detail.20261222T120000123Z.4711.12.jsonl",
            "agent-daemon.2026-12-22.jsonl",
        ] {
            assert_eq!(time_in_name(other), None, "{other}");
        }
    }

    #[test]
    fn detail_stays_within_its_bound_and_the_oldest_goes_first() {
        let dir = TestDir::new("bound");
        dir.write("agent-daemon.2026-12-22.jsonl", 5_000);
        // Full, of the other kind: neither counted nor touched.
        let hub = "hub-detail.20200101T000000000Z.1.1.jsonl";
        std::fs::File::create(dir.0.join(hub))
            .unwrap()
            .set_len(FOLDER_BYTES)
            .unwrap();
        for day in 1..=4 {
            dir.write(&named(day, 1), 900);
        }

        let mut files = dir.files();
        for number in 0..100 {
            files.write_line(&line(number)).unwrap();
            assert!(dir.total() <= FOLDER, "{} bytes", dir.total());
            if number == 5 {
                // Room for one more file: the oldest went, and only it.
                let names = dir.detail_names();
                assert_eq!(names[..names.len() - 1], [2, 3, 4].map(|day| named(day, 1)));
            }
        }
        let text = dir.text();
        assert!(text.trim_end().ends_with("line-0099;"));
        assert!(!text.contains("line-0000;"));
        // The newest 30 lines at least: three whole files beside the one written.
        for number in 70..100 {
            assert!(text.contains(&format!("line-{number:04};")), "{number}");
        }
        let kept = |name: &str| std::fs::metadata(dir.0.join(name)).unwrap().len();
        assert_eq!(kept(hub), 48_000_000);
        let usual = std::fs::read(dir.0.join("agent-daemon.2026-12-22.jsonl")).unwrap();
        assert_eq!(usual, vec![b'o'; 5_000]);
    }

    #[test]
    fn two_agents_writing_at_once_share_one_bound() {
        let dir = TestDir::new("two-agents");
        std::thread::scope(|scope| {
            let writers: Vec<_> = (0..2)
                .map(|agent| {
                    let mut files = dir.files();
                    scope.spawn(move || {
                        for number in 0..200 {
                            // The other one may hold what room there is.
                            let _ = files.write_line(&line(agent * 1_000 + number));
                        }
                        files.write_line(&line(agent * 1_000 + 999)).unwrap();
                        files
                    })
                })
                .collect();
            while !writers.iter().all(|writer| writer.is_finished()) {
                assert!(dir.total() <= FOLDER, "{} bytes", dir.total());
            }
            let _both: Vec<_> = writers
                .into_iter()
                .map(|writer| writer.join().unwrap())
                .collect();
            let text = dir.text();
            assert!(text.contains("line-0999;"), "{text}");
            assert!(text.contains("line-1999;"), "{text}");
            assert!(dir.total() <= FOLDER);
        });
    }

    #[test]
    fn a_file_is_named_for_the_moment_it_starts() {
        let dir = TestDir::new("named");
        let pid = std::process::id();
        let mut files = dir.files();
        for number in 0..11 {
            files.write_line(&line(number)).unwrap();
        }
        // The second starts in the same millisecond, and is later all the same.
        assert_eq!(
            dir.names(),
            [
                format!("agent-detail.20261223T120000000Z.{pid}.1.jsonl"),
                format!("agent-detail.20261223T120000001Z.{pid}.2.jsonl"),
                "agent-detail.lock".to_owned(),
            ]
        );
    }

    /// A name made later than the latest one there is still a time that exists.
    #[test]
    fn the_name_after_the_end_of_a_minute_is_in_the_next_one() {
        for (latest, next) in [
            ("20261223T120000000Z", "20261223T120000001Z"),
            ("20261223T120059999Z", "20261223T120100000Z"),
            ("20261223T235959999Z", "20261224T000000000Z"),
            ("20270228T235959999Z", "20270301T000000000Z"),
            ("20280228T235959999Z", "20280229T000000000Z"),
            ("20271231T235959999Z", "20280101T000000000Z"),
        ] {
            let dir = TestDir::new("next");
            dir.write(&format!("agent-detail.{latest}.1.1.jsonl"), 1);
            // The clock is set back to well before it.
            let mut files = dir.files_at(Arc::new(AtomicU64::new(NOON - 3 * 86_400)));
            files.write_line(&line(0)).unwrap();
            let pid = std::process::id();
            assert_eq!(
                dir.detail_names()[1],
                format!("agent-detail.{next}.{pid}.1.jsonl")
            );
        }
    }

    #[test]
    fn a_clock_set_back_does_not_make_the_newest_lines_the_oldest() {
        let dir = TestDir::new("clock");
        let clock = Arc::new(AtomicU64::new(NOON));
        let mut files = dir.files_at(Arc::clone(&clock));
        for number in 0..40 {
            files.write_line(&line(number)).unwrap();
        }
        clock.store(NOON - 3 * 86_400, Ordering::Relaxed);
        for number in 40..55 {
            files.write_line(&line(number)).unwrap();
        }
        // Another agent, which knows of the later files by their names alone.
        drop(files);
        let mut files = dir.files_at(clock);
        for number in 55..70 {
            files.write_line(&line(number)).unwrap();
        }
        // Lines read in the order of the names are in the order written.
        let text = dir.text();
        let numbers: Vec<&str> = text.split_whitespace().collect();
        assert_eq!(numbers.last(), Some(&"line-0069;"));
        assert!(numbers.is_sorted(), "{numbers:?}");
        assert!(numbers.contains(&"line-0040;"));
        assert!(numbers.contains(&"line-0055;"));
        assert!(!numbers.contains(&"line-0000;"));
    }

    #[test]
    fn a_folder_whose_every_file_is_being_written_takes_no_new_line() {
        let dir = TestDir::new("in-use");
        let mut mine = dir.files();
        mine.write_line(&line(0)).unwrap();
        mine.close();
        let mut others: Vec<DetailFiles> = (0..3).map(|_| dir.files()).collect();
        for (number, other) in others.iter_mut().enumerate() {
            other.write_line(&line(100 + number)).unwrap();
        }
        // Room was left for the finished file; a fourth writer takes it.
        let mut fourth = dir.files();
        fourth.write_line(&line(104)).unwrap();
        // Deleting this one would not make room enough: it stays too.
        dir.write(&named(1, 1), 100);
        let before = (dir.detail_names(), dir.text());

        assert!(mine.write_line(&line(1)).is_err());
        assert_eq!((dir.detail_names(), dir.text()), before);

        others[0].close();
        mine.write_line(&line(2)).unwrap();
        assert!(dir.text().contains("line-0002;"));
        assert!(!dir.text().contains("line-0100;"));
        assert!(dir.text().contains("line-0101;"));
    }

    #[test]
    fn a_folder_nothing_can_be_deleted_from_takes_no_new_line() {
        let dir = TestDir::new("undeletable");
        for day in 1..=3 {
            dir.write(&named(day, 1), 1_000);
        }
        let mut files = dir.files();
        for number in 0..10 {
            files.write_line(&line(number)).unwrap();
        }
        let before = (dir.detail_names(), dir.text());

        files.refuse_deletion = true;
        assert!(files.write_line(&line(10)).is_err());
        assert_eq!((dir.detail_names(), dir.text()), before);

        files.refuse_deletion = false;
        files.write_line(&line(11)).unwrap();
        assert!(dir.text().contains("line-0011;"));
        assert!(!dir.detail_names().contains(&named(1, 1)));
    }

    /// Point `link` at the directory `target`, as an account without rights
    /// can on each system.
    fn link_to(target: &Path, link: &Path) {
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, link).unwrap();
        #[cfg(windows)]
        {
            let made = std::process::Command::new("cmd.exe")
                .args(["/C", "mklink", "/J"])
                .args([link, target])
                .output()
                .unwrap();
            assert!(made.status.success(), "{made:?}");
        }
    }

    #[test]
    fn what_is_not_a_finished_detail_file_is_never_deleted() {
        let dir = TestDir::new("look-alikes");
        let elsewhere = TestDir::new("elsewhere");
        elsewhere.write("kept.txt", 2_000);
        dir.write("agent-detail.notes.jsonl", 2_000);
        dir.write("agent-daemon.2020-01-01.jsonl", 2_000);
        link_to(&elsewhere.0, &dir.0.join(named(1, 1)));
        #[cfg(unix)]
        link_to(&elsewhere.0.join("kept.txt"), &dir.0.join(named(1, 2)));
        std::fs::create_dir(dir.0.join(named(1, 3))).unwrap();
        let clock = Arc::new(AtomicU64::new(NOON - 9 * 365 * 86_400));
        let mut running = dir.files_at(clock);
        running.write_line(&line(7)).unwrap();
        let in_use = dir
            .detail_names()
            .into_iter()
            .find(|name| dir.0.join(name).is_file() && !name.contains("T000000000Z"))
            .unwrap();
        for number in 1..=3 {
            dir.write(&named(2, number), 1_000);
        }

        let mut files = dir.files();
        for number in 100..200 {
            files.write_line(&line(number)).unwrap();
        }

        let names = dir.names();
        for kept in [
            "agent-detail.notes.jsonl",
            "agent-daemon.2020-01-01.jsonl",
            &named(1, 1),
            &named(1, 3),
            &in_use,
        ] {
            assert!(names.iter().any(|name| name == kept), "{kept}: {names:?}");
        }
        #[cfg(unix)]
        assert!(names.contains(&named(1, 2)));
        assert_eq!(elsewhere.names(), ["kept.txt"]);
        for number in 1..=3 {
            assert!(!names.contains(&named(2, number)), "{names:?}");
        }
        // Nor do they take the room of the detail: only the running agent's file
        // does, beside three of this one's.
        assert!(dir.text_of_files().contains("line-0180;"), "{names:?}");
        running.write_line(&line(8)).unwrap();
        let text = std::fs::read_to_string(dir.0.join(in_use)).unwrap();
        assert!(text.contains("line-0007;") && text.contains("line-0008;"));
    }

    /// Windows refuses to delete a file its writer holds.
    #[cfg(unix)]
    #[test]
    fn a_file_deleted_by_hand_is_followed_by_another() {
        use std::os::unix::fs::PermissionsExt;
        let dir = TestDir::new("by-hand");
        let mut files = dir.files();
        files.write_line(&line(0)).unwrap();
        let first = dir.0.join(&dir.detail_names()[0]);
        let mode = std::fs::metadata(&first).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
        std::fs::remove_file(first).unwrap();
        files.write_line(&line(1)).unwrap();
        assert!(dir.text().contains("line-0001;"));
    }
}
