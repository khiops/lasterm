//! `lasterm-agent --export-logs`: this agent's log files on standard output,
//! for a hub that downloads them (#1339).
//!
//! The output is a contract between versions, described in docs/PROTOCOL.md
//! ("The export of an agent's logs"): the start mark, then records, each a line
//! of ASCII, `data` followed by the bytes it counts. Only `end` says that
//! everything was given. A change that an older hub could not read needs another
//! option.
//!
//! Nothing here connects, creates or logs: the folder stays as it was.

use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use crate::{detail_files, logging};

/// What starts the output. The NUL keeps it from being anything a shell's
/// start-up files print before it.
const START: &[u8] = b"\0lasterm-export-logs 1\n";

/// How much of a file is in memory at a time, and the most one `data` carries.
const BUFFER_BYTES: usize = 64 * 1024;

/// Write the export of `dir`, or of this agent's own logs folder, on standard
/// output. The exit status is for a person; a hub reads the output alone.
pub fn run(dir: Option<PathBuf>) -> i32 {
    let mut out = io::stdout().lock();
    match export(dir.or_else(logging::logs_dir), &mut out) {
        Ok(()) => 0,
        Err(error) => {
            // Refused when it is the output that is gone, and then nobody reads it.
            let _ = out.write_all(b"failed\n").and_then(|()| out.flush());
            let _ = writeln!(io::stderr(), "the logs could not be read: {error}");
            1
        }
    }
}

fn export(dir: Option<PathBuf>, out: &mut impl Write) -> io::Result<()> {
    out.write_all(START)?;
    out.flush()?;
    let dir = dir.ok_or_else(|| io::Error::other("the logs folder cannot be told"))?;
    let mut buffer = vec![0; BUFFER_BYTES];
    for name in names(&dir)? {
        let Some(mut file) = open_regular(&dir.join(&name))? else {
            continue;
        };
        let size = file.metadata()?.len();
        let end = last_line_end(&mut file, size, &mut buffer)?;
        if end == 0 {
            continue;
        }
        writeln!(out, "file {name}")?;
        out.flush()?;
        copy(&mut file, end, &mut buffer, out)?;
    }
    out.write_all(b"end\n")?;
    out.flush()
}

/// The names of the agent's log files in `dir`, the usual ones first, each kind
/// oldest first. A folder that does not exist has none.
fn names(dir: &Path) -> io::Result<Vec<String>> {
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error),
    };
    let mut names = Vec::new();
    for entry in entries {
        let Ok(name) = entry?.file_name().into_string() else {
            continue;
        };
        if logging::is_log_file(&name) || detail_files::is_detail_file(&name) {
            names.push(name);
        }
    }
    names.sort();
    Ok(names)
}

/// Open `path` if it is a regular file: `None` for one gone since it was
/// listed, a link or anything else. What is judged is the file opened, and
/// opening waits on nothing, a FIFO included.
fn open_regular(path: &Path) -> io::Result<Option<File>> {
    let mut options = File::options();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
        };
        options
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let error = match options.open(path) {
        Ok(file) => {
            return Ok(file.metadata()?.is_file().then_some(file));
        }
        Err(error) => error,
    };
    // A link, a socket or a folder may refuse to be opened at all: only a
    // regular file that does is a failure.
    match std::fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_file() => Err(error),
        Ok(_) => Ok(None),
        Err(gone) if gone.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(error),
    }
}

/// Where the last whole line ends within the first `size` bytes; 0 when there
/// is none. Read from the end, a buffer at a time.
fn last_line_end(file: &mut File, size: u64, buffer: &mut [u8]) -> io::Result<u64> {
    let mut end = size;
    while end > 0 {
        let length = end.min(buffer.len() as u64);
        let start = end - length;
        let chunk = &mut buffer[..length as usize];
        file.seek(SeekFrom::Start(start))?;
        file.read_exact(chunk)?;
        if let Some(at) = chunk.iter().rposition(|&byte| byte == b'\n') {
            return Ok(start + at as u64 + 1);
        }
        end = start;
    }
    Ok(0)
}

/// The first `length` bytes of `file`, as `data` records.
fn copy(file: &mut File, length: u64, buffer: &mut [u8], out: &mut impl Write) -> io::Result<()> {
    file.seek(SeekFrom::Start(0))?;
    let mut left = length;
    while left > 0 {
        let chunk = &mut buffer[..left.min(BUFFER_BYTES as u64) as usize];
        file.read_exact(chunk)?;
        writeln!(out, "data {}", chunk.len())?;
        out.write_all(chunk)?;
        out.flush()?;
        left -= chunk.len() as u64;
    }
    Ok(())
}
