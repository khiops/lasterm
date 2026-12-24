//! "Open logs folder" in Settings › Logs (#1339): the folder where the hub of
//! this computer writes its logs, opened in the system's file manager.
//!
//! The page names no folder. The path comes from this process, whose state
//! directory is the one of the hub it launched (both follow the build channel),
//! so the folder a remote machine's agent gave can never be the one opened.

use std::path::{Path, PathBuf};

/// Open `logs` under `state_dir`, created when nothing was logged there yet.
pub(crate) fn open_in(
    state_dir: &Path,
    open: impl FnOnce(&Path) -> std::io::Result<()>,
) -> std::io::Result<()> {
    let logs = state_dir.join("logs");
    create(&logs)?;
    // Where the folder really is. Windows keeps the folders a Store app creates
    // under AppData in its package's own, and shows them to that app under their
    // usual path, which File Explorer would not find.
    #[expect(
        clippy::disallowed_methods,
        reason = "resolves the non-protected logs directory"
    )]
    let real = std::fs::canonicalize(&logs)?;
    open(&without_verbatim_prefix(real))
}

#[expect(
    clippy::disallowed_methods,
    reason = "creates the non-protected logs directory"
)]
fn create(logs: &Path) -> std::io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(logs)
}

/// `canonicalize` answers `\\?\C:\…` on Windows, which File Explorer does not open.
fn without_verbatim_prefix(path: PathBuf) -> PathBuf {
    let Some(text) = path.to_str() else {
        return path;
    };
    if let Some(share) = text.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{share}"));
    }
    match text.strip_prefix(r"\\?\") {
        Some(plain) => PathBuf::from(plain),
        None => path,
    }
}

/// Show `folder` in File Explorer, or in the desktop's file manager.
pub(crate) fn show(folder: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    explorer("", folder)?;
    #[cfg(not(windows))]
    std::process::Command::new("xdg-open").arg(folder).spawn()?;
    Ok(())
}

/// Show `file` in its folder, selected where the file manager can.
pub(crate) fn select(file: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    return explorer("/select,", file);
    #[cfg(not(windows))]
    show(file.parent().unwrap_or(file))
}

#[cfg(windows)]
fn explorer(switch: &str, path: &Path) -> std::io::Result<()> {
    use std::os::windows::process::CommandExt;
    // In quotes always: File Explorer reads a comma as the end of a path.
    let mut argument = std::ffi::OsString::from(format!("{switch}\""));
    argument.push(path);
    argument.push("\"");
    std::process::Command::new("explorer")
        .raw_arg(argument)
        .spawn()?;
    Ok(())
}
