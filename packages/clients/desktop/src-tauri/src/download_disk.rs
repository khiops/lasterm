//! What the download engine does to the disk (#840), one operation each, behind
//! [`Disk`] so that a test can stop the app before or after any of them.
//!
//! A file is known by its volume and its id there, read whole: Windows' ids go
//! past what a double holds, so they are kept as text and never pass through
//! the page.

use serde::{Deserialize, Serialize};
use std::fs::{File, OpenOptions};
use std::io::{self, Seek, SeekFrom, Write};
use std::path::Path;
use std::time::{Duration, SystemTime};

/// One file of this computer: its volume, and its id on that volume.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) struct FileId {
    pub volume: u64,
    pub file: u128,
}

impl Serialize for FileId {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&format!("{:x}:{:x}", self.volume, self.file))
    }
}

impl<'de> Deserialize<'de> for FileId {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let text = String::deserialize(deserializer)?;
        let parsed = text.split_once(':').and_then(|(volume, file)| {
            Some(Self {
                volume: u64::from_str_radix(volume, 16).ok()?,
                file: u128::from_str_radix(file, 16).ok()?,
            })
        });
        parsed.ok_or_else(|| serde::de::Error::custom("not a file id"))
    }
}

/// A regular file, as it was when looked at: the same one later has all three.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Known {
    pub id: FileId,
    pub size: u64,
    /// Seconds and nanoseconds since the epoch.
    pub modified: (i64, u32),
}

/// What a name holds, no link followed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Seen {
    Nothing,
    /// A regular file, with its identity when it can be read.
    File(Option<Known>),
    /// A folder, a cloud-synchronised one included.
    Folder,
    /// A link, a junction, a device.
    Other,
}

pub(crate) trait Disk: Send + Sync {
    /// What `path` holds. A path whose folder is missing holds nothing.
    fn look(&self, path: &Path) -> io::Result<Seen>;
    /// Whether `path` is a folder that can be reached, through a link too.
    fn is_folder(&self, path: &Path) -> bool;
    /// A new empty file, refused when the name is taken.
    fn create_partial(&self, path: &Path) -> io::Result<File>;
    /// A file to go on writing, a link refused or opened as itself.
    fn open_partial(&self, path: &Path) -> io::Result<File>;
    fn identify(&self, file: &File) -> io::Result<Known>;
    /// Cut `file` to `length`, and go on from there.
    fn cut(&self, file: &mut File, length: u64) -> io::Result<()>;
    fn write(&self, file: &mut File, bytes: &[u8]) -> io::Result<()>;
    fn sync(&self, file: &File) -> io::Result<()>;
    /// Give `from` the name `to`, in one step that refuses a taken one.
    fn take_name(&self, from: &Path, to: &Path) -> io::Result<()>;
    /// Give `from` the name `to`, in one step that replaces the file there.
    fn replace(&self, from: &Path, to: &Path) -> io::Result<()>;
    /// Give the file `from` a second name, refused when it is taken.
    fn link(&self, from: &Path, to: &Path) -> io::Result<()>;
    fn remove(&self, path: &Path) -> io::Result<()>;
    fn create_folder(&self, path: &Path) -> io::Result<()>;
    /// Add `line` to a record at `at`, its length before that line: whatever a
    /// failed write left past it goes first.
    fn add_line(&self, record: &mut File, at: u64, line: &[u8]) -> io::Result<()>;
    fn pause(&self, duration: Duration);
}

pub(crate) struct RealDisk;

fn since_epoch(time: SystemTime) -> (i64, u32) {
    match time.duration_since(SystemTime::UNIX_EPOCH) {
        Ok(after) => (after.as_secs() as i64, after.subsec_nanos()),
        Err(before) => {
            let before = before.duration();
            let seconds = -(before.as_secs() as i64);
            // Counted up from the second before, as after 1970.
            match before.subsec_nanos() {
                0 => (seconds, 0),
                nanos => (seconds - 1, 1_000_000_000 - nanos),
            }
        }
    }
}

#[cfg(windows)]
fn file_id(file: &File) -> io::Result<FileId> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        FileIdInfo, GetFileInformationByHandle, GetFileInformationByHandleEx,
        BY_HANDLE_FILE_INFORMATION, FILE_ID_INFO,
    };
    let handle = file.as_raw_handle();
    let mut info = FILE_ID_INFO::default();
    // SAFETY: the handle is open, and the buffer is a FILE_ID_INFO of the size given.
    let read = unsafe {
        GetFileInformationByHandleEx(
            handle,
            FileIdInfo,
            (&raw mut info).cast(),
            size_of::<FILE_ID_INFO>() as u32,
        )
    };
    if read != 0 {
        return Ok(FileId {
            volume: info.VolumeSerialNumber,
            file: u128::from_le_bytes(info.FileId.Identifier),
        });
    }
    // A file system without 128-bit ids (FAT, some network ones).
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: the handle is open, and the buffer is the structure the call fills.
    if unsafe { GetFileInformationByHandle(handle, &raw mut info) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(FileId {
        volume: u64::from(info.dwVolumeSerialNumber),
        file: (u128::from(info.nFileIndexHigh) << 32) | u128::from(info.nFileIndexLow),
    })
}

#[cfg(unix)]
fn file_id(file: &File) -> io::Result<FileId> {
    use std::os::unix::fs::MetadataExt;
    let metadata = file.metadata()?;
    Ok(FileId {
        volume: metadata.dev(),
        file: u128::from(metadata.ino()),
    })
}

/// Options that open a name itself, never what a link there points to.
fn no_link(options: &mut OpenOptions) -> &mut OpenOptions {
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
        };
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
    }
}

/// Whether nothing is at a path, its folder missing included.
fn is_missing(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
    )
}

#[cfg(windows)]
fn wide(path: &Path) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    path.as_os_str().encode_wide().chain([0]).collect()
}

impl Disk for RealDisk {
    #[expect(
        clippy::disallowed_methods,
        reason = "looks at a download's names in a folder the person chose"
    )]
    fn look(&self, path: &Path) -> io::Result<Seen> {
        let metadata = match std::fs::symlink_metadata(path) {
            Ok(metadata) => metadata,
            Err(error) if is_missing(&error) => return Ok(Seen::Nothing),
            Err(error) => return Err(error),
        };
        if metadata.is_dir() {
            return Ok(Seen::Folder);
        }
        if !metadata.is_file() {
            return Ok(Seen::Other);
        }
        let mut options = OpenOptions::new();
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            // The attributes alone: a file another program holds can be told too.
            options.access_mode(windows_sys::Win32::Storage::FileSystem::FILE_READ_ATTRIBUTES);
        }
        #[cfg(unix)]
        options.read(true);
        let known = no_link(&mut options)
            .open(path)
            .and_then(|file| self.identify(&file));
        #[cfg(unix)]
        let known = known.or_else(|_| {
            // A file its owner may not read is still told by its metadata.
            use std::os::unix::fs::MetadataExt;
            Ok::<_, io::Error>(Known {
                id: FileId {
                    volume: metadata.dev(),
                    file: u128::from(metadata.ino()),
                },
                size: metadata.len(),
                modified: since_epoch(metadata.modified()?),
            })
        });
        Ok(Seen::File(known.ok()))
    }

    #[expect(
        clippy::disallowed_methods,
        reason = "looks at the folder the person chose for a download"
    )]
    fn is_folder(&self, path: &Path) -> bool {
        std::fs::metadata(path).is_ok_and(|metadata| metadata.is_dir())
    }

    #[expect(
        clippy::disallowed_methods,
        reason = "creates a partial download in a folder the person chose"
    )]
    fn create_partial(&self, path: &Path) -> io::Result<File> {
        OpenOptions::new().write(true).create_new(true).open(path)
    }

    #[expect(
        clippy::disallowed_methods,
        reason = "goes on with a partial download the shell created"
    )]
    fn open_partial(&self, path: &Path) -> io::Result<File> {
        no_link(OpenOptions::new().write(true)).open(path)
    }

    fn identify(&self, file: &File) -> io::Result<Known> {
        let metadata = file.metadata()?;
        if !metadata.is_file() {
            return Err(io::Error::other("not a regular file"));
        }
        Ok(Known {
            id: file_id(file)?,
            size: metadata.len(),
            modified: since_epoch(metadata.modified()?),
        })
    }

    fn cut(&self, file: &mut File, length: u64) -> io::Result<()> {
        file.set_len(length)?;
        file.seek(SeekFrom::Start(length)).map(|_| ())
    }

    fn write(&self, file: &mut File, bytes: &[u8]) -> io::Result<()> {
        file.write_all(bytes)
    }

    fn sync(&self, file: &File) -> io::Result<()> {
        file.sync_all()
    }

    #[cfg(windows)]
    fn take_name(&self, from: &Path, to: &Path) -> io::Result<()> {
        use windows_sys::Win32::Storage::FileSystem::MoveFileExW;
        let (from, to) = (wide(from), wide(to));
        #[expect(
            clippy::disallowed_methods,
            reason = "places a download in a folder the person chose"
        )]
        // SAFETY: both paths end with a NUL and live through the call. Without
        // MOVEFILE_REPLACE_EXISTING, a taken name is refused.
        if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), 0) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    #[cfg(target_os = "linux")]
    fn take_name(&self, from: &Path, to: &Path) -> io::Result<()> {
        use std::os::unix::ffi::OsStrExt;
        let text = |path: &Path| std::ffi::CString::new(path.as_os_str().as_bytes());
        let (from, to) = (text(from)?, text(to)?);
        // SAFETY: both paths end with a NUL and live through the call.
        let moved = unsafe {
            libc::renameat2(
                libc::AT_FDCWD,
                from.as_ptr(),
                libc::AT_FDCWD,
                to.as_ptr(),
                libc::RENAME_NOREPLACE,
            )
        };
        if moved == 0 {
            Ok(())
        } else {
            Err(io::Error::last_os_error())
        }
    }

    #[cfg(not(any(windows, target_os = "linux")))]
    fn take_name(&self, _from: &Path, _to: &Path) -> io::Result<()> {
        Err(io::ErrorKind::Unsupported.into())
    }

    #[expect(
        clippy::disallowed_methods,
        reason = "replaces, in a folder the person chose, the file they agreed to replace"
    )]
    fn replace(&self, from: &Path, to: &Path) -> io::Result<()> {
        std::fs::rename(from, to)
    }

    #[expect(
        clippy::disallowed_methods,
        reason = "places a download in a folder the person chose"
    )]
    fn link(&self, from: &Path, to: &Path) -> io::Result<()> {
        std::fs::hard_link(from, to)
    }

    #[expect(
        clippy::disallowed_methods,
        reason = "removes a partial download the shell created itself"
    )]
    fn remove(&self, path: &Path) -> io::Result<()> {
        std::fs::remove_file(path)
    }

    #[expect(
        clippy::disallowed_methods,
        reason = "creates a downloaded folder in one the person chose"
    )]
    fn create_folder(&self, path: &Path) -> io::Result<()> {
        std::fs::create_dir(path)
    }

    fn add_line(&self, record: &mut File, at: u64, line: &[u8]) -> io::Result<()> {
        if record.metadata()?.len() != at {
            record.set_len(at)?;
        }
        record.seek(SeekFrom::Start(at))?;
        record.write_all(line)
    }

    fn pause(&self, duration: Duration) {
        std::thread::sleep(duration);
    }
}

/// Whether a step failed because the file system does not have it, so that
/// another one may do.
pub(crate) fn step_unsupported(error: &io::Error) -> bool {
    if error.kind() == io::ErrorKind::Unsupported {
        return true;
    }
    #[cfg(windows)]
    // ERROR_INVALID_FUNCTION, ERROR_NOT_SUPPORTED, ERROR_INVALID_PARAMETER
    let codes = [1, 50, 87];
    #[cfg(unix)]
    // EPERM is what FAT answers to a hard link.
    let codes = [libc::EPERM, libc::EINVAL, libc::ENOSYS, libc::EOPNOTSUPP];
    error
        .raw_os_error()
        .is_some_and(|code| codes.contains(&code))
}

/// Whether a step was refused because the name is taken.
pub(crate) fn name_taken(error: &io::Error) -> bool {
    error.kind() == io::ErrorKind::AlreadyExists
}

#[cfg(test)]
mod tests {
    use super::*;

    // Written out: ids that a double rounds to one number (#1344).
    #[test]
    fn a_file_id_keeps_every_digit_through_the_record() {
        for (file, text) in [
            (10_977_524_102_549_848_u128, "\"2a:27000000a55158\""),
            (10_977_524_102_549_849_u128, "\"2a:27000000a55159\""),
        ] {
            let id = FileId { volume: 42, file };
            assert_eq!(serde_json::to_string(&id).unwrap(), text);
            assert_eq!(serde_json::from_str::<FileId>(text).unwrap(), id);
        }
        assert!(serde_json::from_str::<FileId>("\"42\"").is_err());
    }

    #[test]
    fn a_time_before_1970_is_not_the_one_as_long_after() {
        let half = Duration::from_millis(500);
        let epoch = SystemTime::UNIX_EPOCH;
        assert_eq!(since_epoch(epoch + half), (0, 500_000_000));
        assert_eq!(since_epoch(epoch - half), (-1, 500_000_000));
        assert_eq!(since_epoch(epoch - 2 * half), (-1, 0));
    }
}
