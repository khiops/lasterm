/// End-to-end integration tests for lasterm-agent.
///
/// Each test spawns the real binary via `CARGO_BIN_EXE_lasterm-agent`,
/// communicates over stdin/stdout using 4-byte LE length-prefixed MessagePack
/// frames, and verifies correct protocol behavior.
///
/// All reads use `tokio::time::timeout` to prevent test hangs.
use std::time::Duration;

use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/// A shell this platform actually has, and the flag that makes it run one
/// command and exit. These tests spawn the real binary, so they cannot share the
/// equivalent helper in `pty.rs`'s unit tests — the crate has no lib target.
/// Hardcoding `/bin/sh` failed every one of these on Windows for as long as they
/// existed, unnoticed because CI never ran the Rust suite there.
fn test_shell() -> (&'static str, &'static str) {
    if cfg!(windows) {
        ("cmd.exe", "/C")
    } else {
        ("/bin/sh", "-c")
    }
}

async fn spawn_agent() -> Child {
    let binary = env!("CARGO_BIN_EXE_lasterm-agent");
    Command::new(binary)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        // stderr must be inherited or actively drained — piping without reading
        // fills the OS pipe buffer and blocks the agent's tracing subscriber,
        // deadlocking the tokio runtime (especially on Windows with ConPTY).
        .stderr(std::process::Stdio::inherit())
        .spawn()
        .expect("failed to spawn lasterm-agent binary")
}

/// Read one length-prefixed frame from stdout and decode as `rmpv::Value`.
async fn read_frame(stdout: &mut ChildStdout) -> rmpv::Value {
    let mut len_buf = [0u8; 4];
    stdout
        .read_exact(&mut len_buf)
        .await
        .expect("read length header");
    let len = u32::from_le_bytes(len_buf) as usize;
    let mut payload = vec![0u8; len];
    stdout.read_exact(&mut payload).await.expect("read payload");
    rmp_serde::from_slice(&payload).expect("decode msgpack frame")
}

/// Read one frame with a deadline; panics if the timeout fires.
async fn read_frame_timeout(stdout: &mut ChildStdout, secs: u64) -> rmpv::Value {
    tokio::time::timeout(Duration::from_secs(secs), read_frame(stdout))
        .await
        .expect("read_frame timed out")
}

/// Encode `msg` as a length-prefixed MessagePack frame and write it to stdin.
async fn write_frame(stdin: &mut ChildStdin, msg: &rmpv::Value) {
    let payload = rmp_serde::to_vec_named(msg).expect("encode msgpack frame");
    let len = (payload.len() as u32).to_le_bytes();
    stdin.write_all(&len).await.expect("write length header");
    stdin.write_all(&payload).await.expect("write payload");
    stdin.flush().await.expect("flush stdin");
}

/// Build a `rmpv::Value::Map` from `(&str, rmpv::Value)` pairs.
fn msgmap(pairs: Vec<(&str, rmpv::Value)>) -> rmpv::Value {
    rmpv::Value::Map(
        pairs
            .into_iter()
            .map(|(k, v)| (rmpv::Value::String(k.into()), v))
            .collect(),
    )
}

fn sv(s: &str) -> rmpv::Value {
    rmpv::Value::String(s.into())
}

fn iv(n: i64) -> rmpv::Value {
    rmpv::Value::Integer(n.into())
}

#[cfg(unix)]
fn daemon_fixture_dir(label: &str) -> std::path::PathBuf {
    use std::os::unix::fs::DirBuilderExt;

    let dir =
        std::env::temp_dir().join(format!("lasterm-agent-{label}-{}", ulid::Ulid::generate()));
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&dir)
        .expect("create private daemon fixture directory");
    dir
}

// Copies an executable and waits until no other process can still hold it open
// for writing, so the caller can execute it without hitting ETXTBSY.
//
// A `flock` belongs to the open file description, so a child that inherited the
// writable descriptor before reaching execve inherited the exclusive lock with
// it, and the shared probe below cannot succeed until that child is gone. This
// holds where flock is the kernel's own lock. On a filesystem where Linux
// emulates flock through fcntl byte-range locks — NFS — the lock is not
// inherited across fork, the fence proves nothing, and the caller is back to the
// intermittent ETXTBSY this exists to remove. That is the prior behaviour, not a
// new failure, and TMPDIR is a local filesystem everywhere this suite runs.
//
// Matches its only caller, which is `cfg(target_os = "linux")` because the
// behaviour it fences is Linux's ETXTBSY. A wider `cfg(unix)` here compiles the
// helper with no caller on macOS, where `clippy --all-targets -- -D warnings`
// then fails on dead_code.
#[cfg(target_os = "linux")]
async fn install_executable_fixture(
    source: &std::path::Path,
    destination: &std::path::Path,
) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::fd::AsRawFd;
    use std::os::unix::fs::OpenOptionsExt;

    let mut destination_file = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o700)
        .open(destination)?;
    let mut source_file = std::fs::File::open(source)?;
    std::io::copy(&mut source_file, &mut destination_file)?;
    drop(source_file);
    destination_file.flush()?;

    let result = unsafe { libc::flock(destination_file.as_raw_fd(), libc::LOCK_EX) };
    if result != 0 {
        return Err(std::io::Error::last_os_error());
    }
    // Dropping our descriptor leaves this lock held only by children that
    // inherited this writable open file description before reaching execve.
    drop(destination_file);

    let started = tokio::time::Instant::now();
    let deadline = started + Duration::from_secs(5);
    loop {
        let destination_file = std::fs::File::open(destination)?;
        let result =
            unsafe { libc::flock(destination_file.as_raw_fd(), libc::LOCK_SH | libc::LOCK_NB) };
        if result == 0 {
            drop(destination_file);
            return Ok(());
        }

        let error = std::io::Error::last_os_error();
        let is_contended = matches!(
            error.raw_os_error(),
            Some(code) if code == libc::EWOULDBLOCK || code == libc::EAGAIN
        );
        if !is_contended {
            return Err(error);
        }
        drop(destination_file);

        let now = tokio::time::Instant::now();
        let elapsed = now.duration_since(started);
        assert!(
            now < deadline,
            "timed out draining inherited writers for {} after {elapsed:?}",
            destination.display()
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

#[cfg(unix)]
async fn wait_for_record(socket: &std::path::Path, prefix: &str) -> std::path::PathBuf {
    let directory = socket.parent().expect("socket has parent directory");
    let socket = socket.to_str().expect("UTF-8 socket path");
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        for entry in std::fs::read_dir(directory).expect("read daemon state directory") {
            let path = entry.expect("read daemon state entry").path();
            if path
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with(prefix) && name.ends_with(".json"))
                && serde_json::from_slice::<serde_json::Value>(
                    &std::fs::read(&path).expect("read identity record"),
                )
                .ok()
                .and_then(|record| record["socket"].as_str().map(str::to_owned))
                .as_deref()
                    == Some(socket)
            {
                return path;
            }
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for {prefix} record for {socket}"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

#[cfg(unix)]
async fn wait_for_replacement_record(
    socket: &std::path::Path,
    previous_pid: u64,
) -> std::path::PathBuf {
    let record = wait_for_record(socket, "agent.identity-").await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let current_pid = serde_json::from_slice::<serde_json::Value>(
            &std::fs::read(&record).expect("read identity record"),
        )
        .expect("parse identity record")["pid"]
            .as_u64()
            .expect("identity record pid");
        if current_pid != previous_pid {
            return record;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for replacement identity record"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

#[cfg(unix)]
async fn spawn_daemon(socket: &std::path::Path) -> Child {
    spawn_daemon_from(env!("CARGO_BIN_EXE_lasterm-agent"), socket).await
}

#[cfg(unix)]
async fn spawn_daemon_from(binary: &str, socket: &std::path::Path) -> Child {
    let state_home = socket.parent().expect("socket has parent directory");
    Command::new(binary)
        .args([
            "--daemon",
            "--socket",
            socket.to_str().expect("UTF-8 socket path"),
        ])
        // Both directories the daemon reads: with the real XDG_CONFIG_HOME, an
        // auth.json on the developer's machine would switch these tests to
        // authenticated mode, so their outcome would depend on that machine.
        .env("XDG_STATE_HOME", state_home)
        .env("XDG_CONFIG_HOME", state_home)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::inherit())
        .spawn()
        .expect("spawn daemon")
}

struct DaemonGuard(Child);

impl std::ops::Deref for DaemonGuard {
    type Target = Child;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

impl std::ops::DerefMut for DaemonGuard {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.0
    }
}

impl Drop for DaemonGuard {
    fn drop(&mut self) {
        let _ = self.0.start_kill();
    }
}

#[cfg(unix)]
async fn invoke_stop(socket: &std::path::Path) -> String {
    let output = invoke_stop_output(socket).await;
    assert!(output.status.success(), "stop process failed: {output:?}");
    String::from_utf8(output.stdout).expect("stop output is UTF-8")
}

#[cfg(unix)]
async fn invoke_stop_output(socket: &std::path::Path) -> std::process::Output {
    Command::new(env!("CARGO_BIN_EXE_lasterm-agent"))
        .args([
            "--stop",
            "--socket",
            socket.to_str().expect("UTF-8 socket path"),
        ])
        .output()
        .await
        .expect("run stop mode")
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

/// Stop validates the daemon identity before SIGTERM and only reports success
/// once that exact identity has disappeared.
#[cfg(unix)]
#[tokio::test]
async fn stop_mode_stops_a_real_daemon_and_leaves_its_clean_exit_record() {
    let dir = daemon_fixture_dir("stop-clean");
    let socket = dir.join("agent.socket");
    let mut daemon = DaemonGuard(spawn_daemon(&socket).await);
    let live = wait_for_record(&socket, "agent.identity-").await;

    assert_eq!(invoke_stop(&socket).await.trim(), "stopped");
    assert!(daemon.wait().await.expect("wait daemon").success());
    assert!(
        !live.exists(),
        "clean shutdown removes the live identity record"
    );
    let exit = wait_for_record(&socket, "agent.exit-").await;
    let exit_json: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&exit).expect("exit record"))
            .expect("valid exit record JSON");
    assert_eq!(exit_json["outcome"], "stopped");
    assert_eq!(exit_json["stop_requested"], true);
    assert_eq!(exit_json["forced"], false);

    std::fs::remove_dir_all(dir).expect("remove daemon fixture directory");
    // Mutation caught: publishing as soon as the signal task is spawned lets
    // this immediate stop take SIGTERM's default disposition instead of the
    // daemon's graceful teardown path.
}

/// A hard kill cannot run the exit-record path, so its live identity remains
/// as evidence that a later stopper must validate rather than trust it.
#[cfg(unix)]
#[tokio::test]
async fn forced_kill_leaves_live_identity_and_no_exit_record() {
    let dir = daemon_fixture_dir("forced-kill");
    let socket = dir.join("agent.socket");
    let mut daemon = DaemonGuard(spawn_daemon(&socket).await);
    let live = wait_for_record(&socket, "agent.identity-").await;
    let killed_pid = serde_json::from_slice::<serde_json::Value>(
        &std::fs::read(&live).expect("read live identity record"),
    )
    .expect("parse live identity record")["pid"]
        .as_u64()
        .expect("live identity pid");

    daemon.kill().await.expect("force kill daemon");
    let _ = daemon.wait().await.expect("wait forced daemon");
    assert!(
        live.exists(),
        "forced kill must leave the live record behind"
    );
    assert!(
        std::fs::read_dir(&dir)
            .expect("read state directory")
            .flatten()
            .all(|entry| !entry
                .file_name()
                .to_string_lossy()
                .starts_with("agent.exit-")),
        "forced kill cannot leave a clean exit record"
    );

    // SIGKILL skips all cleanup. The next daemon removes the stale endpoint
    // and starts, replacing the stale record after it has bound.
    let mut replacement = DaemonGuard(spawn_daemon(&socket).await);
    let replacement_live = wait_for_replacement_record(&socket, killed_pid).await;
    assert_eq!(invoke_stop(&socket).await.trim(), "stopped");
    assert!(replacement
        .wait()
        .await
        .expect("wait replacement daemon")
        .success());
    assert!(
        !replacement_live.exists(),
        "the replacement's clean shutdown removes its live record"
    );

    std::fs::remove_dir_all(dir).expect("remove daemon fixture directory");
}

#[cfg(unix)]
#[tokio::test]
async fn stopping_one_sibling_socket_leaves_the_other_daemon_running() {
    let dir = daemon_fixture_dir("sibling-sockets");
    let first_socket = dir.join("first.socket");
    let second_socket = dir.join("second.socket");
    let mut first = DaemonGuard(spawn_daemon(&first_socket).await);
    let mut second = DaemonGuard(spawn_daemon(&second_socket).await);
    let first_record = wait_for_record(&first_socket, "agent.identity-").await;
    let second_record = wait_for_record(&second_socket, "agent.identity-").await;
    assert_ne!(first_record, second_record, "each socket owns its record");

    assert_eq!(invoke_stop(&first_socket).await.trim(), "stopped");
    assert!(first.wait().await.expect("wait first daemon").success());
    assert!(
        second.try_wait().expect("inspect second daemon").is_none(),
        "stopping the first socket must not stop its sibling"
    );

    assert_eq!(invoke_stop(&second_socket).await.trim(), "stopped");
    assert!(second.wait().await.expect("wait second daemon").success());
    std::fs::remove_dir_all(dir).expect("remove daemon fixture directory");
    // Mutation caught: restoring a fixed record name makes the second daemon
    // overwrite the first, so stopping first.socket stops second.socket.
}

// A test for "the daemon exits between the pidfd liveness check and the /proc
// read, and stop reports it as gone rather than as an I/O error" lived here and
// was removed. It started the stopper, slept 10 ms and killed the daemon, hoping
// the stopper had already read and validated the record. When it had not, stop
// correctly reported a stale record and the assertion failed — so the test was
// red at random, which is worse for the suite than the coverage was worth.
//
// The window it aimed at is between two syscalls in one function and cannot be
// pinned from another process. Covering it needs a seam inside `identity`, not
// an integration test. Until someone adds one, the ESRCH and ENOENT arms around
// `identity.rs`'s probe are unverified: reverting them to propagate the error
// would make an already-exited daemon look like a failure, and nothing here
// would notice.

#[tokio::test]
async fn contradictory_stop_modes_are_rejected() {
    for mode in ["--daemon", "--stdio"] {
        let output = Command::new(env!("CARGO_BIN_EXE_lasterm-agent"))
            .args([mode, "--stop"])
            .output()
            .await
            .expect("run contradictory CLI modes");
        assert!(!output.status.success(), "{mode} with --stop must fail");
    }
    // Mutation caught: accepting a daemon-only option with --stop silently
    // ignores the selected daemon configuration.
}

/// #733: on Windows the binary refuses a `--socket` that is not a named pipe, for
/// `--stop` as for `--daemon`, before it derives any identity or state from it.
#[cfg(windows)]
#[tokio::test]
async fn a_non_pipe_socket_is_refused_on_windows() {
    for mode in ["--stop", "--daemon"] {
        let output = Command::new(env!("CARGO_BIN_EXE_lasterm-agent"))
            .args([mode, "--socket", r"C:\not\a\pipe.sock"])
            .output()
            .await
            .expect("run the agent with a non-pipe socket");
        assert!(!output.status.success(), "{mode} must fail");
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(stderr.contains("not a named pipe"), "{mode}: {stderr}");
    }
    // Mutation caught: dropping the check in main.rs lets `--stop` report "not
    // running" for a path no daemon could ever have listened on.
}

#[cfg(unix)]
#[tokio::test]
async fn planted_record_in_world_writable_directory_does_not_signal_a_process() {
    use std::os::unix::fs::PermissionsExt;

    let dir = daemon_fixture_dir("world-writable-identity");
    let socket = dir.join("agent.socket");
    let mut daemon = DaemonGuard(spawn_daemon(&socket).await);
    let record = wait_for_record(&socket, "agent.identity-").await;
    let planted = std::fs::read(&record).expect("read live daemon record");
    std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o777))
        .expect("make fixture directory world writable");
    std::fs::remove_file(&record).expect("remove original record before planting");
    std::fs::write(&record, planted).expect("plant a valid-looking record");

    let output = invoke_stop_output(&socket).await;
    assert!(
        !output.status.success(),
        "untrusted record must not be acted on"
    );
    assert!(
        daemon.try_wait().expect("inspect daemon").is_none(),
        "a planted record in a writable directory must not signal its process"
    );

    std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700))
        .expect("restore private fixture directory");
    assert_eq!(invoke_stop(&socket).await.trim(), "stopped");
    assert!(daemon.wait().await.expect("wait daemon").success());
    std::fs::remove_dir_all(dir).expect("remove daemon fixture directory");
    // Mutation caught: removing the reader-side directory check causes --stop
    // to signal the process named by an attacker-planted record.
}

#[cfg(unix)]
#[tokio::test]
async fn stop_normalizes_relative_socket_spellings() {
    let dir = daemon_fixture_dir("relative-socket-identity");
    let raw_socket = "agent.socket";
    let absolute_socket = dir.join(raw_socket);
    let mut daemon = DaemonGuard(
        Command::new(env!("CARGO_BIN_EXE_lasterm-agent"))
            .args(["--daemon", "--socket", raw_socket])
            .current_dir(&dir)
            .env("XDG_STATE_HOME", &dir)
            .env("XDG_CONFIG_HOME", &dir)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::inherit())
            .spawn()
            .expect("spawn daemon with a relative socket spelling"),
    );
    let _record = wait_for_record(&absolute_socket, "agent.identity-").await;

    let output = Command::new(env!("CARGO_BIN_EXE_lasterm-agent"))
        .args(["--stop", "--socket", "./agent.socket"])
        .current_dir(&dir)
        .output()
        .await
        .expect("stop daemon with an equivalent relative spelling");
    assert!(output.status.success(), "stop process failed: {output:?}");
    assert_eq!(String::from_utf8_lossy(&output.stdout).trim(), "stopped");
    assert!(daemon.wait().await.expect("wait daemon").success());
    std::fs::remove_dir_all(dir).expect("remove daemon fixture directory");
    // Mutation caught: deriving the record directory from raw input makes
    // `agent.socket` and `./agent.socket` select different state locations.
}

#[cfg(unix)]
#[tokio::test]
async fn executable_mismatch_is_not_reported_as_stopped() {
    let dir = daemon_fixture_dir("executable-mismatch");
    let socket = dir.join("agent.socket");
    let mut daemon = DaemonGuard(spawn_daemon(&socket).await);
    let record = wait_for_record(&socket, "agent.identity-").await;
    let mut json: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&record).expect("read identity record"))
            .expect("parse identity record");
    json["executable_file_identity"]["inode"] = serde_json::Value::from(u64::MAX);
    std::fs::write(&record, serde_json::to_vec(&json).expect("encode record"))
        .expect("mutate identity record");

    let output = invoke_stop_output(&socket).await;
    assert!(
        !output.status.success(),
        "a mismatch is not a successful stop"
    );
    assert_eq!(
        String::from_utf8(output.stdout)
            .expect("stop output is UTF-8")
            .trim(),
        "record does not match a live process"
    );
    assert!(daemon.try_wait().expect("inspect daemon").is_none());
    daemon.kill().await.expect("clean up daemon");
    let _ = daemon.wait().await.expect("wait daemon");
    std::fs::remove_dir_all(dir).expect("remove daemon fixture directory");
    // Mutation caught: treating a post-validation mismatch as disappearance
    // reports `stopped` while the daemon continues running.
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn replaced_daemon_binary_remains_stoppable() {
    let dir = daemon_fixture_dir("replaced-binary");
    let socket = dir.join("agent.socket");
    let running_binary = dir.join("lasterm-agent-running");
    install_executable_fixture(
        std::path::Path::new(env!("CARGO_BIN_EXE_lasterm-agent")),
        &running_binary,
    )
    .await
    .expect("install running agent binary");
    let mut daemon = DaemonGuard(
        spawn_daemon_from(running_binary.to_str().expect("UTF-8 binary path"), &socket).await,
    );
    let _record = wait_for_record(&socket, "agent.identity-").await;
    let replacement = dir.join("lasterm-agent-replacement");
    // This file is renamed over the running binary and never executed, so it
    // does not need the inherited-writer fence used for `running_binary`.
    std::fs::copy(env!("CARGO_BIN_EXE_lasterm-agent"), &replacement)
        .expect("copy replacement agent binary");
    std::fs::rename(&replacement, &running_binary).expect("replace daemon binary atomically");

    assert_eq!(invoke_stop(&socket).await.trim(), "stopped");
    assert!(daemon.wait().await.expect("wait daemon").success());
    std::fs::remove_dir_all(dir).expect("remove daemon fixture directory");
    // Mutation caught: comparing /proc/<pid>/exe's deleted pathname instead of
    // the opened executable inode refuses an upgraded-but-live daemon.
}

/// A daemon endpoint with a throwaway profile of its own, for the daemon and
/// for every `--stop` aimed at it, on either platform: a socket whose records
/// sit beside it on Unix, a named pipe whose records go to the state directory
/// on Windows. Every directory the agent reads is set, so nothing reaches the
/// profile of whoever runs the tests.
struct StopFixture {
    dir: std::path::PathBuf,
    socket: String,
}

impl StopFixture {
    fn new(label: &str) -> Self {
        let id = ulid::Ulid::generate();
        let dir = std::env::temp_dir().join(format!("lasterm-agent-{label}-{id}"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            std::fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(&dir)
                .expect("create private daemon fixture directory");
        }
        #[cfg(not(unix))]
        std::fs::create_dir_all(&dir).expect("create daemon fixture directory");
        let socket = if cfg!(windows) {
            format!(r"\\.\pipe\lasterm-agent-{label}-{id}")
        } else {
            dir.join("agent.socket")
                .to_str()
                .expect("UTF-8 socket path")
                .to_owned()
        };
        Self { dir, socket }
    }

    /// Where the daemon's identity records go.
    fn record_dir(&self) -> std::path::PathBuf {
        if cfg!(windows) {
            self.dir.join("lasterm")
        } else {
            self.dir.clone()
        }
    }

    fn agent(&self, mode: &str) -> Command {
        self.agent_from(
            std::path::Path::new(env!("CARGO_BIN_EXE_lasterm-agent")),
            mode,
        )
    }

    fn agent_from(&self, binary: &std::path::Path, mode: &str) -> Command {
        let mut command = Command::new(binary);
        command
            .args([mode, "--socket", &self.socket])
            .env("XDG_STATE_HOME", &self.dir)
            .env("XDG_CONFIG_HOME", &self.dir)
            .env("LOCALAPPDATA", &self.dir)
            .env("APPDATA", &self.dir);
        command
    }

    fn spawn_daemon(&self) -> DaemonGuard {
        DaemonGuard(
            self.agent("--daemon")
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::inherit())
                .spawn()
                .expect("spawn daemon"),
        )
    }

    /// Run `--stop`: whether it exited 0, and the word it printed.
    async fn stop(&self) -> (bool, String) {
        let output = self.stop_output().await;
        let said = String::from_utf8(output.stdout).expect("stop output is UTF-8");
        (output.status.success(), said.trim().to_owned())
    }

    async fn stop_output(&self) -> std::process::Output {
        self.agent("--stop").output().await.expect("run stop mode")
    }

    /// The daemon's live identity record, once it is published.
    async fn live_record(&self) -> std::path::PathBuf {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        loop {
            let found = std::fs::read_dir(self.record_dir())
                .ok()
                .and_then(|entries| {
                    entries.flatten().map(|entry| entry.path()).find(|path| {
                        path.file_name()
                            .and_then(|name| name.to_str())
                            .is_some_and(|name| {
                                name.starts_with("agent.identity-") && name.ends_with(".json")
                            })
                    })
                });
            if let Some(record) = found {
                return record;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "timed out waiting for the live record of {}",
                self.socket
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    fn remove(self) {
        // The daemon is gone, but Windows may release its log file a moment
        // after; a leftover temporary directory fails no test.
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// #871: a daemon that ended without its own cleanup, a crash or a kill, leaves
/// its live record naming a process that is gone. The next stop has nothing to
/// stop: it says so and succeeds, and removes the record. So does the stop
/// after it, which finds no record at all.
#[tokio::test]
async fn stop_mode_reports_a_killed_daemon_not_running_and_clears_its_record() {
    let fixture = StopFixture::new("killed");
    let mut daemon = fixture.spawn_daemon();
    let record = fixture.live_record().await;

    daemon.kill().await.expect("force kill daemon");
    let _ = daemon.wait().await.expect("wait killed daemon");
    assert!(record.exists(), "a kill leaves the live record behind");

    assert_eq!(fixture.stop().await, (true, "not running".to_owned()));
    assert!(
        !record.exists(),
        "the record of a process that is gone goes"
    );
    assert_eq!(fixture.stop().await, (true, "not running".to_owned()));

    fixture.remove();
    // Mutation caught: answering `record does not match a live process` for a
    // recorded process that no longer exists failed every later quit (#871);
    // answering `no record` once the record is removed would fail them too.
}

/// What `--stop` stopped leaves no record. On Unix the daemon removes its own
/// as it exits; on Windows the stop terminates it, so the stop does (#871).
#[tokio::test]
async fn stop_mode_leaves_no_record_of_the_daemon_it_stopped() {
    let fixture = StopFixture::new("stopped-record");
    let mut daemon = fixture.spawn_daemon();
    let record = fixture.live_record().await;

    assert_eq!(fixture.stop().await, (true, "stopped".to_owned()));
    let _ = daemon.wait().await.expect("wait stopped daemon");
    assert!(!record.exists(), "a stopped daemon leaves no live record");
    assert_eq!(fixture.stop().await, (true, "not running".to_owned()));

    fixture.remove();
    // Mutation caught: on Windows, keeping the record of the daemon the stop
    // terminated, which a later reuse of its pid turns into a mismatch.
}

/// #1144: replacing a running Windows daemon first renames its image aside.
/// The identity record keeps the original pathname, while Win32 reports the
/// renamed one. The out-of-band stop must still recognise that same process.
#[cfg(windows)]
#[tokio::test]
async fn deploy_renamed_daemon_binary_remains_stoppable() {
    let fixture = StopFixture::new("deploy-renamed");
    let installed = fixture.dir.join("lasterm-agent.exe");
    std::fs::copy(env!("CARGO_BIN_EXE_lasterm-agent"), &installed)
        .expect("install the daemon binary");
    let mut daemon = DaemonGuard(
        fixture
            .agent_from(&installed, "--daemon")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::inherit())
            .spawn()
            .expect("spawn the installed daemon"),
    );
    let record = fixture.live_record().await;

    let aside = fixture.dir.join("lasterm-agent.exe.old-8da124a46e8d21f5");
    std::fs::rename(&installed, &aside).expect("rename the running daemon image aside");
    std::fs::copy(env!("CARGO_BIN_EXE_lasterm-agent"), &installed)
        .expect("install the replacement daemon binary");

    let output = fixture.stop_output().await;
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert_eq!(
        (output.status.success(), stdout.trim()),
        (true, "stopped"),
        "stop after image rename: status {}, stdout {stdout:?}, stderr {:?}",
        output.status,
        String::from_utf8_lossy(&output.stderr)
    );
    let _ = daemon.wait().await.expect("wait stopped daemon");
    assert!(!record.exists(), "a stopped daemon leaves no live record");

    fixture.remove();
    // Mutation caught: exact path comparison answers `record does not match a
    // live process` and leaves the renamed daemon running.
}

/// SC-09: Agent sends HELLO as the very first frame on stdout.
#[tokio::test]
async fn test_hello_on_startup() {
    let mut agent = spawn_agent().await;
    let mut stdout = agent.stdout.take().unwrap();

    let hello = read_frame_timeout(&mut stdout, 5).await;

    assert_eq!(
        hello["type"].as_str(),
        Some("HELLO"),
        "first frame must be HELLO"
    );
    assert_eq!(hello["version"].as_u64(), Some(1), "version must be 1");
    assert!(
        hello["capabilities"].is_array(),
        "capabilities must be an array"
    );

    agent.kill().await.ok();
}

/// SC-10: HELLO contains shell detection fields (available_shells, default_shell).
#[tokio::test]
async fn test_hello_contains_shells() {
    let mut agent = spawn_agent().await;
    let mut stdout = agent.stdout.take().unwrap();

    let hello = read_frame_timeout(&mut stdout, 5).await;

    let shells = hello["available_shells"]
        .as_array()
        .expect("available_shells must be present in HELLO");
    assert!(!shells.is_empty(), "at least one shell must be detected");

    let default = hello["default_shell"]
        .as_str()
        .expect("default_shell must be present in HELLO");
    assert!(!default.is_empty(), "default_shell must be non-empty");

    // Windows ships Windows PowerShell, so a Windows agent's default is a
    // PowerShell, named as available_shells names it: the hub finds the
    // profile it seeded for that shell by its path (#804).
    if cfg!(windows) {
        let name = default.rsplit('\\').next().unwrap_or(default);
        assert!(
            name.eq_ignore_ascii_case("pwsh.exe") || name.eq_ignore_ascii_case("powershell.exe"),
            "default_shell {default} is not a PowerShell"
        );
        assert!(
            shells.iter().any(|shell| shell.as_str() == Some(default)),
            "default_shell {default} is not in available_shells {shells:?}"
        );
    }

    agent.kill().await.ok();
}

/// SC-27: HEARTBEAT → HEARTBEAT_ACK; ts field is echoed back verbatim.
#[tokio::test]
async fn test_heartbeat_ack() {
    let mut agent = spawn_agent().await;
    let mut stdout = agent.stdout.take().unwrap();
    let mut stdin = agent.stdin.take().unwrap();

    // Consume HELLO before sending commands.
    let _hello = read_frame_timeout(&mut stdout, 5).await;

    let ts = "2026-03-21T00:00:00Z";
    let hb = msgmap(vec![("type", sv("HEARTBEAT")), ("ts", sv(ts))]);
    write_frame(&mut stdin, &hb).await;

    let ack = read_frame_timeout(&mut stdout, 5).await;
    assert_eq!(ack["type"].as_str(), Some("HEARTBEAT_ACK"));
    assert_eq!(
        ack["ts"].as_str(),
        Some(ts),
        "ts must be echoed back verbatim"
    );

    agent.kill().await.ok();
}

/// SC-11: SPAWN with a valid shell → SPAWN_OK containing a non-empty channel_id.
#[tokio::test]
async fn test_spawn_ok() {
    let mut agent = spawn_agent().await;
    let mut stdout = agent.stdout.take().unwrap();
    let mut stdin = agent.stdin.take().unwrap();

    let _hello = read_frame_timeout(&mut stdout, 5).await;

    let spawn_msg = msgmap(vec![
        ("type", sv("SPAWN")),
        ("request_id", sv("req-1")),
        ("shell", sv(test_shell().0)),
        ("cols", iv(80)),
        ("rows", iv(24)),
        ("env_mode", sv("inherit")),
    ]);
    write_frame(&mut stdin, &spawn_msg).await;

    let resp = read_frame_timeout(&mut stdout, 5).await;
    assert_eq!(resp["type"].as_str(), Some("SPAWN_OK"));
    assert_eq!(resp["request_id"].as_str(), Some("req-1"));

    let ch_id = resp["channel_id"]
        .as_str()
        .expect("channel_id must be present in SPAWN_OK");
    assert!(!ch_id.is_empty(), "channel_id must be non-empty");

    agent.kill().await.ok();
}

/// SC-13: SPAWN with a nonexistent shell path → SPAWN_ERR with code SHELL_NOT_FOUND.
#[tokio::test]
async fn test_spawn_nonexistent_shell() {
    let mut agent = spawn_agent().await;
    let mut stdout = agent.stdout.take().unwrap();
    let mut stdin = agent.stdin.take().unwrap();

    let _hello = read_frame_timeout(&mut stdout, 5).await;

    let spawn_msg = msgmap(vec![
        ("type", sv("SPAWN")),
        ("request_id", sv("req-2")),
        ("shell", sv("/nonexistent/shell")),
        ("cols", iv(80)),
        ("rows", iv(24)),
        ("env_mode", sv("inherit")),
    ]);
    write_frame(&mut stdin, &spawn_msg).await;

    let resp = read_frame_timeout(&mut stdout, 5).await;
    assert_eq!(resp["type"].as_str(), Some("SPAWN_ERR"));
    assert_eq!(resp["request_id"].as_str(), Some("req-2"));
    assert_eq!(resp["code"].as_str(), Some("SHELL_NOT_FOUND"));

    agent.kill().await.ok();
}

/// SC-38: Unknown message type → agent sends ERROR INVALID_MESSAGE and continues.
///
/// The FrameReader catches deserialization errors and wraps them as
/// HubToAgent::Error { code: "INVALID_MESSAGE" }, which the handler echoes
/// back to the hub as AgentToHub::Error. The agent does NOT crash.
#[tokio::test]
async fn test_unknown_message_type_sends_error() {
    let mut agent = spawn_agent().await;
    let mut stdout = agent.stdout.take().unwrap();
    let mut stdin = agent.stdin.take().unwrap();

    let _hello = read_frame_timeout(&mut stdout, 5).await;

    // Send an unknown message type
    let unknown = msgmap(vec![
        ("type", sv("UNKNOWN_TYPE_XYZ")),
        ("payload", sv("ignored")),
    ]);
    write_frame(&mut stdin, &unknown).await;

    // Agent should respond with ERROR INVALID_MESSAGE
    let response = read_frame_timeout(&mut stdout, 5).await;
    assert_eq!(response["type"].as_str(), Some("ERROR"));
    assert_eq!(response["code"].as_str(), Some("INVALID_MESSAGE"));
    assert_eq!(
        response["message"].as_str(),
        Some("undecodable frame of 39 bytes")
    );

    // Agent is still alive — send heartbeat to confirm
    let hb = msgmap(vec![("type", sv("HEARTBEAT")), ("ts", sv("alive-check"))]);
    write_frame(&mut stdin, &hb).await;
    let ack = read_frame_timeout(&mut stdout, 5).await;
    assert_eq!(ack["type"].as_str(), Some("HEARTBEAT_ACK"));

    agent.kill().await.ok();
}

/// Full lifecycle: SPAWN → read OUTPUT containing expected text → CHANNEL_EXIT.
#[tokio::test]
async fn test_full_lifecycle() {
    let mut agent = spawn_agent().await;
    let mut stdout = agent.stdout.take().unwrap();
    let mut stdin = agent.stdin.take().unwrap();

    let _hello = read_frame_timeout(&mut stdout, 5).await;

    // Spawn a short-lived command that prints a known string then exits.
    let spawn_msg = msgmap(vec![
        ("type", sv("SPAWN")),
        ("request_id", sv("req-lc")),
        ("shell", sv(test_shell().0)),
        (
            "args",
            // Both shells exit on their own after a `-c` / `/C` command, so the
            // explicit `&& exit 0` this used to carry was doing nothing.
            rmpv::Value::Array(vec![sv(test_shell().1), sv("echo lifecycle_test")]),
        ),
        ("cols", iv(80)),
        ("rows", iv(24)),
        ("env_mode", sv("inherit")),
    ]);
    write_frame(&mut stdin, &spawn_msg).await;

    // SPAWN_OK must be the very first frame after the SPAWN request — no skip loop needed.
    let spawn_ok = read_frame_timeout(&mut stdout, 5).await;
    assert_eq!(spawn_ok["type"].as_str(), Some("SPAWN_OK"));
    let ch_id = spawn_ok["channel_id"].as_str().unwrap().to_string();

    // Read up to CHANNEL_EXIT. It takes the batch loop with the channel's
    // output, behind it, so everything the command printed has arrived by then.
    let mut saw_output = false;
    loop {
        let frame = read_frame_timeout(&mut stdout, 5).await;
        match frame["type"].as_str() {
            Some("OUTPUT") => {
                if let rmpv::Value::Binary(data) = &frame["data"] {
                    if String::from_utf8_lossy(data).contains("lifecycle_test") {
                        saw_output = true;
                    }
                }
            }
            Some("CHANNEL_EXIT") => {
                assert_eq!(
                    frame["channel_id"].as_str(),
                    Some(ch_id.as_str()),
                    "CHANNEL_EXIT channel_id must match the spawned channel"
                );
                break;
            }
            _ => {} // TITLE_CHANGE, PROCESS_TITLE, CWD_CHANGE, BELL — benign, ignore
        }
    }

    assert!(
        saw_output,
        "expected OUTPUT frame containing 'lifecycle_test' before CHANNEL_EXIT"
    );

    agent.kill().await.ok();
}

/// A channel's last output reaches the hub before its exit (#549). OUTPUT waits
/// up to 16 ms in the batch loop, and CHANNEL_EXIT used to go around it: a
/// shell that printed and ended could be reported gone before its last output
/// arrived. Ten rounds, since that race was lost in only some of them.
#[tokio::test]
async fn a_channel_delivers_all_its_output_before_its_exit() {
    let mut agent = spawn_agent().await;
    let mut stdout = agent.stdout.take().unwrap();
    let mut stdin = agent.stdin.take().unwrap();
    let _hello = read_frame_timeout(&mut stdout, 5).await;

    let output_of = |frame: &rmpv::Value, channel_id: &str| -> Option<Vec<u8>> {
        match (
            frame["type"].as_str(),
            frame["channel_id"].as_str(),
            &frame["data"],
        ) {
            (Some("OUTPUT"), Some(id), rmpv::Value::Binary(data)) if id == channel_id => {
                Some(data.clone())
            }
            _ => None,
        }
    };
    let mut ended: Vec<String> = Vec::new();

    for round in 0..10 {
        let channel_id = format!("prints-then-ends-{round}");
        let marker = format!("ordering-marker-{round}");
        let spawn_msg = msgmap(vec![
            ("type", sv("SPAWN")),
            ("request_id", sv(&format!("req-{channel_id}"))),
            ("channel_id", sv(&channel_id)),
            ("shell", sv(test_shell().0)),
            (
                "args",
                rmpv::Value::Array(vec![sv(test_shell().1), sv(&format!("echo {marker}"))]),
            ),
            ("cols", iv(80)),
            ("rows", iv(24)),
            ("env_mode", sv("inherit")),
        ]);
        write_frame(&mut stdin, &spawn_msg).await;

        let mut printed = Vec::new();
        loop {
            let frame = read_frame_timeout(&mut stdout, 10).await;
            for earlier in &ended {
                assert!(
                    output_of(&frame, earlier).is_none(),
                    "OUTPUT for {earlier} arrived after its CHANNEL_EXIT"
                );
            }
            if let Some(data) = output_of(&frame, &channel_id) {
                printed.extend_from_slice(&data);
            }
            if frame["type"].as_str() == Some("CHANNEL_EXIT")
                && frame["channel_id"].as_str() == Some(channel_id.as_str())
            {
                break;
            }
        }
        assert!(
            String::from_utf8_lossy(&printed).contains(&marker),
            "CHANNEL_EXIT for {channel_id} arrived before its output {marker:?}"
        );
        ended.push(channel_id);
    }

    // Well past one batch interval: output still held back would come now.
    while let Ok(frame) =
        tokio::time::timeout(Duration::from_millis(300), read_frame(&mut stdout)).await
    {
        for earlier in &ended {
            assert!(
                output_of(&frame, earlier).is_none(),
                "OUTPUT for {earlier} arrived after its CHANNEL_EXIT"
            );
        }
    }

    agent.kill().await.ok();
}

/// A snapshot and the output around it reach the hub in the order the screen
/// took them (#931). The output a snapshot holds arrives before it, and what
/// arrives after it is output it does not hold: `last_seq` is the seq of the
/// last read it holds. OUTPUT used to wait up to 16 ms in the batch loop while
/// ATTACH_OK and SNAPSHOT_RES went around it, so a snapshot could hold a line
/// its OUTPUT brought again after it, and a pane wrote the line twice.
///
/// Each round's shell prints a line, waits for one, then prints another. The
/// test asks for snapshots one answer at a time, alternating ATTACH and
/// SNAPSHOT_REQ, sends the line once a snapshot shows the first, and goes on
/// until one shows the second and for 300 ms more: output then comes on both
/// sides of a snapshot. Ten rounds, since the old order was lost only when a
/// batch went out between a read and the next snapshot.
#[tokio::test]
async fn a_snapshot_reaches_the_hub_between_the_output_it_holds_and_the_output_after_it() {
    let mut agent = spawn_agent().await;
    let mut stdout = agent.stdout.take().unwrap();
    let mut stdin = agent.stdin.take().unwrap();
    let _hello = read_frame_timeout(&mut stdout, 5).await;

    for round in 0..10 {
        let channel_id = format!("snapshot-order-{round}");
        let first = format!("snapshot-marker-{round}-a");
        let second = format!("snapshot-marker-{round}-b");
        // The command line spells the markers otherwise, so that only the
        // command's output holds them: not an echo, not a window title.
        let command = if cfg!(windows) {
            format!(
                "echo snapshot-mark^er-{round}-a& set /p line=& echo snapshot-mark^er-{round}-b& ping -n 3 127.0.0.1 >nul"
            )
        } else {
            format!(
                "echo snapshot-mark\"\"er-{round}-a; read line; echo snapshot-mark\"\"er-{round}-b; sleep 2"
            )
        };
        write_frame(
            &mut stdin,
            &msgmap(vec![
                ("type", sv("SPAWN")),
                ("request_id", sv(&format!("req-{channel_id}"))),
                ("channel_id", sv(&channel_id)),
                ("shell", sv(test_shell().0)),
                (
                    "args",
                    rmpv::Value::Array(vec![sv(test_shell().1), sv(&command)]),
                ),
                ("cols", iv(80)),
                ("rows", iv(24)),
                ("env_mode", sv("inherit")),
            ]),
        )
        .await;

        let ask = |asked: u32| {
            if asked.is_multiple_of(2) {
                msgmap(vec![
                    ("type", sv("ATTACH")),
                    ("channel_id", sv(&channel_id)),
                    ("request_id", sv(&format!("attach-{round}-{asked}"))),
                ])
            } else {
                msgmap(vec![
                    ("type", sv("SNAPSHOT_REQ")),
                    ("channel_id", sv(&channel_id)),
                ])
            }
        };
        let mut seen: Vec<Seen> = Vec::new();
        let mut asked: u32 = 0;
        let mut line_sent = false;
        let mut second_shown: Option<std::time::Instant> = None;
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        loop {
            assert!(
                std::time::Instant::now() < deadline,
                "{channel_id}: no snapshot showed {second:?} within 10 s"
            );
            let frame = read_frame_timeout(&mut stdout, 10).await;
            if frame["channel_id"].as_str() != Some(channel_id.as_str()) {
                continue;
            }
            match frame["type"].as_str() {
                Some("SPAWN_OK") => {}
                Some("OUTPUT") => {
                    let rmpv::Value::Binary(data) = &frame["data"] else {
                        panic!("OUTPUT without data");
                    };
                    seen.push(Seen::Output {
                        seq: frame["seq"].as_u64().expect("OUTPUT seq"),
                        data: data.clone(),
                    });
                    continue;
                }
                Some("ATTACH_OK") | Some("SNAPSHOT_RES") => {
                    let screen = frame["snapshot"]["serialized"]
                        .as_str()
                        .expect("snapshot text")
                        .to_string();
                    if !line_sent && screen.contains(&first) {
                        let line: &[u8] = if cfg!(windows) { b"go\r" } else { b"go\n" };
                        write_frame(
                            &mut stdin,
                            &msgmap(vec![
                                ("type", sv("INPUT")),
                                ("channel_id", sv(&channel_id)),
                                ("data", rmpv::Value::Binary(line.to_vec())),
                            ]),
                        )
                        .await;
                        line_sent = true;
                    }
                    if second_shown.is_none() && screen.contains(&second) {
                        second_shown = Some(std::time::Instant::now());
                    }
                    seen.push(Seen::Snapshot {
                        last_seq: frame["last_seq"].as_u64().expect("last_seq"),
                        screen,
                    });
                }
                Some("CHANNEL_EXIT") => panic!("{channel_id} ended before the test was done"),
                _ => continue,
            }
            // Well past one batch interval after the last line was first
            // shown: anything held back would be here by now.
            if second_shown.is_some_and(|at| at.elapsed() > Duration::from_millis(300)) {
                break;
            }
            write_frame(&mut stdin, &ask(asked)).await;
            asked += 1;
        }
        write_frame(
            &mut stdin,
            &msgmap(vec![
                ("type", sv("DESTROY")),
                ("channel_id", sv(&channel_id)),
            ]),
        )
        .await;

        assert_snapshots_split_the_output(&channel_id, &seen, &[&first, &second]);
    }

    agent.kill().await.ok();
}

/// One frame of a channel, in the order it arrived.
enum Seen {
    Output { seq: u64, data: Vec<u8> },
    Snapshot { last_seq: u64, screen: String },
}

/// What #931 asks of a channel's frames: output came after some snapshot (so
/// the bound below is tested); no snapshot shows a marker before an OUTPUT
/// brought it (the duplicate); the OUTPUT before each snapshot has a seq up to
/// its `last_seq`, and the OUTPUT after it a greater one.
fn assert_snapshots_split_the_output(channel_id: &str, seen: &[Seen], markers: &[&str]) {
    let first_snapshot = seen
        .iter()
        .position(|item| matches!(item, Seen::Snapshot { .. }))
        .unwrap_or_else(|| panic!("{channel_id}: no snapshot came"));
    assert!(
        seen[first_snapshot..]
            .iter()
            .any(|item| matches!(item, Seen::Output { .. })),
        "{channel_id}: no OUTPUT came after a snapshot"
    );
    for (at, item) in seen.iter().enumerate() {
        let Seen::Snapshot { screen, .. } = item else {
            continue;
        };
        let before: Vec<u8> = seen[..at]
            .iter()
            .filter_map(|earlier| match earlier {
                Seen::Output { data, .. } => Some(data.as_slice()),
                Seen::Snapshot { .. } => None,
            })
            .flatten()
            .copied()
            .collect();
        for marker in markers {
            if screen.contains(marker) {
                assert!(
                    String::from_utf8_lossy(&before).contains(marker),
                    "{channel_id}: a snapshot showed {marker:?} before the OUTPUT that printed it"
                );
            }
        }
    }
    for (at, item) in seen.iter().enumerate() {
        let Seen::Snapshot { last_seq, .. } = item else {
            continue;
        };
        for earlier in &seen[..at] {
            if let Seen::Output { seq, .. } = earlier {
                assert!(
                    seq <= last_seq,
                    "{channel_id}: OUTPUT {seq} came before a snapshot whose last_seq is {last_seq}"
                );
            }
        }
        for later in &seen[at + 1..] {
            if let Seen::Output { seq, .. } = later {
                assert!(
                    seq > last_seq,
                    "{channel_id}: OUTPUT {seq} came after a snapshot whose last_seq is {last_seq}"
                );
            }
        }
    }
}

/// SC-28: Closing stdin (EOF) causes the agent to exit with code 0 (graceful shutdown).
#[tokio::test]
async fn test_stdin_eof_graceful_shutdown() {
    let mut agent = spawn_agent().await;
    let mut stdout = agent.stdout.take().unwrap();
    let stdin = agent.stdin.take().unwrap();

    let _hello = read_frame_timeout(&mut stdout, 5).await;

    // Close stdin — triggers the `n == 0` branch in run_stdio.
    drop(stdin);

    let status = tokio::time::timeout(Duration::from_secs(5), agent.wait())
        .await
        .expect("agent did not exit within 5 s after stdin EOF")
        .expect("wait() failed");

    assert!(status.success(), "agent must exit with code 0 on stdin EOF");
}

/// Multiple sequential heartbeats are all acknowledged in order with matching ts.
#[tokio::test]
async fn test_multiple_heartbeats_in_order() {
    let mut agent = spawn_agent().await;
    let mut stdout = agent.stdout.take().unwrap();
    let mut stdin = agent.stdin.take().unwrap();

    let _hello = read_frame_timeout(&mut stdout, 5).await;

    for i in 0u32..3 {
        let ts = format!("2026-03-21T00:00:0{i}Z");
        let hb = msgmap(vec![("type", sv("HEARTBEAT")), ("ts", sv(&ts))]);
        write_frame(&mut stdin, &hb).await;

        let ack = read_frame_timeout(&mut stdout, 5).await;
        assert_eq!(
            ack["type"].as_str(),
            Some("HEARTBEAT_ACK"),
            "heartbeat {i} must be acked"
        );
        assert_eq!(
            ack["ts"].as_str(),
            Some(ts.as_str()),
            "ts must match for heartbeat {i}"
        );
    }

    agent.kill().await.ok();
}

// ---------------------------------------------------------------------------
// Windows ConPTY — verify no stdout leak
// ---------------------------------------------------------------------------

/// Verify that ConPTY child output doesn't leak onto the agent's stdout.
///
/// The bug: when the hub spawns the agent in --stdio mode and the agent spawns
/// cmd.exe via ConPTY, the cmd.exe banner ("Microsoft Windows...") was leaking
/// onto the agent's stdout pipe, corrupting the MessagePack protocol stream.
/// The hub would see `Incoming frame too large: 1919117645` (ASCII "Micr").
///
/// The fix: `protect_stdio_handles()` clears HANDLE_FLAG_INHERIT on the agent's
/// stdout/stderr before any ConPTY creation, preventing conhost.exe from
/// inheriting the protocol pipe.
#[cfg(windows)]
#[tokio::test]
async fn test_conpty_no_stdout_leak() {
    let mut agent = spawn_agent().await;
    let mut stdout = agent.stdout.take().unwrap();
    let mut stdin = agent.stdin.take().unwrap();

    // HELLO should always be valid.
    let hello = read_frame_timeout(&mut stdout, 5).await;
    assert_eq!(hello["type"].as_str(), Some("HELLO"));

    // Spawn cmd.exe — triggers ConPTY creation internally.
    let spawn_msg = msgmap(vec![
        ("type", sv("SPAWN")),
        ("request_id", sv("req-conpty")),
        ("shell", sv("cmd.exe")),
        ("cols", iv(80)),
        ("rows", iv(24)),
        ("env_mode", sv("inherit")),
    ]);
    write_frame(&mut stdin, &spawn_msg).await;

    // ── PRIMARY ASSERTION ──────────────────────────────────────────────────
    // The next frame MUST be SPAWN_OK — not raw ASCII "Microsoft Windows..."
    // If the ConPTY stdout leak is present, read_frame_timeout panics because
    // the first 4 bytes of "Micr" decode as length 1919117645 (> MAX_FRAME_SIZE).
    let resp = read_frame_timeout(&mut stdout, 10).await;
    assert_eq!(
        resp["type"].as_str(),
        Some("SPAWN_OK"),
        "Expected SPAWN_OK but got {:?} — ConPTY output may have leaked onto stdout",
        resp
    );
    assert!(
        resp["channel_id"].as_str().is_some_and(|s| !s.is_empty()),
        "SPAWN_OK must contain a non-empty channel_id"
    );

    // ── SECONDARY: verify all subsequent frames are valid protocol ──────
    // Read a few frames to confirm no delayed corruption.
    for i in 0..5 {
        match tokio::time::timeout(Duration::from_secs(2), read_frame(&mut stdout)).await {
            Ok(frame) => {
                let ft = frame["type"].as_str().unwrap_or("(none)");
                assert!(
                    matches!(
                        ft,
                        "OUTPUT"
                            | "TITLE_CHANGE"
                            | "PROCESS_TITLE"
                            | "CWD_CHANGE"
                            | "BELL"
                            | "NOTIFICATION"
                            | "CHANNEL_EXIT"
                    ),
                    "Frame {} has unexpected type {:?} — possible protocol corruption",
                    i,
                    ft
                );
                if ft == "CHANNEL_EXIT" {
                    break;
                }
            }
            Err(_) => break, // timeout — OK, no more frames
        }
    }

    agent.kill().await.ok();
}

/// Regression: SPAWN_OK must be the very first frame after a SPAWN request,
/// even when the shell exits immediately (e.g. `exit 0`).
///
/// Before the fix, tokio work-stealing could run the PTY reader task before
/// `handle_spawn` enqueued SPAWN_OK, causing CHANNEL_EXIT to arrive first —
/// a protocol inversion (PROTOCOL.md §SPAWN_OK is the "channel exists" ack).
///
/// Post-fix this is deterministic: SPAWN_OK is enqueued *before*
/// `spawn_reader_task` is called, so no reader frame can precede it in the
/// single FIFO mpsc channel regardless of scheduler ordering.
#[tokio::test]
async fn test_spawn_ok_precedes_channel_exit() {
    let mut agent = spawn_agent().await;
    let mut stdout = agent.stdout.take().unwrap();
    let mut stdin = agent.stdin.take().unwrap();

    // Consume the mandatory HELLO frame.
    let hello = read_frame_timeout(&mut stdout, 5).await;
    assert_eq!(hello["type"].as_str(), Some("HELLO"));

    // Spawn a shell that exits immediately — maximises scheduler pressure on
    // the race window between SPAWN_OK and the reader task's CHANNEL_EXIT.
    let spawn_msg = msgmap(vec![
        ("type", sv("SPAWN")),
        ("request_id", sv("req-ordering")),
        ("shell", sv(test_shell().0)),
        (
            "args",
            rmpv::Value::Array(vec![sv(test_shell().1), sv("exit 0")]),
        ),
        ("cols", iv(80)),
        ("rows", iv(24)),
        ("env_mode", sv("inherit")),
    ]);
    write_frame(&mut stdin, &spawn_msg).await;

    // PRIMARY ASSERTION: the very first frame after SPAWN must be SPAWN_OK.
    // No skip loop — any other frame type here is a protocol violation.
    let first = read_frame_timeout(&mut stdout, 5).await;
    assert_eq!(
        first["type"].as_str(),
        Some("SPAWN_OK"),
        "SPAWN_OK must be the first agent->hub frame after SPAWN; got {:?}",
        first
    );
    assert!(
        first["channel_id"].as_str().is_some_and(|s| !s.is_empty()),
        "SPAWN_OK must carry a non-empty channel_id"
    );
    assert_eq!(
        first["request_id"].as_str(),
        Some("req-ordering"),
        "SPAWN_OK request_id must echo the SPAWN request_id"
    );

    agent.kill().await.ok();
}

/// The numbers a terminal shows, in order: every run of exactly seven digits
/// outside its escape sequences.
fn seven_digit_numbers(output: &[u8]) -> Vec<usize> {
    let mut shown = Vec::with_capacity(output.len());
    let mut i = 0;
    while i < output.len() {
        if output[i] != 0x1b {
            shown.push(output[i]);
            i += 1;
            continue;
        }
        match output.get(i + 1) {
            Some(b'[') => {
                i += 2;
                while i < output.len() && !(0x40..=0x7e).contains(&output[i]) {
                    i += 1;
                }
                i += 1;
            }
            Some(b']') => {
                i += 2;
                while i < output.len() && output[i] != 0x07 && output[i] != 0x1b {
                    i += 1;
                }
                i += if output.get(i) == Some(&0x1b) { 2 } else { 1 };
            }
            _ => i += 2,
        }
    }
    shown
        .split(|b| !b.is_ascii_digit())
        .filter(|run| run.len() == 7)
        .map(|run| std::str::from_utf8(run).unwrap().parse().unwrap())
        .collect()
}

/// A hub that stops reading the agent's stdout holds back its terminal: the
/// program writing to it blocks, where the agent used to read on into memory
/// for as long as the program printed. Once the hub reads again, everything
/// the program printed arrives, once and in order (#553).
#[tokio::test]
async fn a_hub_that_stops_reading_stdout_holds_its_terminal_back() {
    // 8 bytes a line, 2 MiB: well over what the agent holds before it stops
    // reading (1 MiB), the stdout pipe and the PTY's own buffers together (up
    // to 256 KiB more in ConPTY's pump on Windows).
    const LINES: usize = 256 * 1024;
    // Longer than an agent reading on takes to see all of it through ConPTY,
    // the slowest of the PTYs.
    const HOLD: Duration = Duration::from_secs(5);
    let dir = std::env::temp_dir().join(format!(
        "lasterm-stdio-held-back-{}",
        ulid::Ulid::generate().to_string().to_lowercase()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let numbers = dir.join("numbers.txt");
    let done = dir.join("done");
    let text: String = (1..=LINES).map(|n| format!("{n:07}\n")).collect();
    std::fs::write(&numbers, text).unwrap();
    let command = if cfg!(windows) {
        format!("type {} & echo done> {}", numbers.display(), done.display())
    } else {
        format!(
            "cat '{}'; echo done > '{}'",
            numbers.display(),
            done.display()
        )
    };

    let mut agent = spawn_agent().await;
    let mut stdout = agent.stdout.take().unwrap();
    let mut stdin = agent.stdin.take().unwrap();
    let _hello = read_frame_timeout(&mut stdout, 5).await;
    write_frame(
        &mut stdin,
        &msgmap(vec![
            ("type", sv("SPAWN")),
            ("request_id", sv("req-held-back")),
            ("channel_id", sv("held-back")),
            ("shell", sv(test_shell().0)),
            (
                "args",
                rmpv::Value::Array(vec![sv(test_shell().1), sv(&command)]),
            ),
            ("cols", iv(80)),
            ("rows", iv(24)),
            ("env_mode", sv("inherit")),
        ]),
    )
    .await;
    let spawned = read_frame_timeout(&mut stdout, 10).await;
    assert_eq!(spawned["type"].as_str(), Some("SPAWN_OK"), "{spawned:?}");

    // Read nothing for a while: the program must stay blocked.
    tokio::time::sleep(HOLD).await;
    assert!(
        !done.exists(),
        "the program wrote everything to its terminal while nobody read the agent's \
         stdout: the agent kept reading that terminal into memory"
    );

    let mut printed = Vec::new();
    loop {
        let frame = read_frame_timeout(&mut stdout, 60).await;
        if frame["channel_id"].as_str() != Some("held-back") {
            continue;
        }
        match (frame["type"].as_str(), &frame["data"]) {
            (Some("OUTPUT"), rmpv::Value::Binary(data)) => printed.extend_from_slice(data),
            (Some("CHANNEL_EXIT"), _) => break,
            _ => {}
        }
    }
    let shown = seven_digit_numbers(&printed);
    assert!(
        shown == (1..=LINES).collect::<Vec<_>>(),
        "{} numbers of {LINES} arrived, or out of order; the last is {:?}",
        shown.len(),
        shown.last()
    );
    tokio::time::timeout(Duration::from_secs(30), async {
        while !done.exists() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("the program finished once the hub read again");

    agent.kill().await.ok();
    let _ = std::fs::remove_dir_all(&dir);
}

/// #1084: a dev hub starts its daemon with `--channel dev`, and the daemon then
/// keeps its state (its log, its records) and reads its configuration
/// (`auth.json`) in the lasterm-dev directories, not the Store build's. Without
/// the flag, the names are lasterm, as every earlier hub expects.
#[tokio::test]
async fn the_channel_flag_picks_the_daemons_directories() {
    for (channel_args, expected, other) in [
        (&["--channel", "dev"][..], "lasterm-dev", "lasterm"),
        (&[][..], "lasterm", "lasterm-dev"),
    ] {
        let root =
            std::env::temp_dir().join(format!("lasterm-agent-channel-{}", ulid::Ulid::generate()));
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            std::fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(&root)
                .expect("create private fixture directory");
        }
        #[cfg(not(unix))]
        std::fs::create_dir_all(&root).expect("create fixture directory");
        #[cfg(unix)]
        let socket = root.join("agent.socket").to_string_lossy().into_owned();
        #[cfg(not(unix))]
        let socket = format!(
            r"\.\pipe\lasterm-agent-channel-test-{}",
            ulid::Ulid::generate().to_string().to_lowercase()
        );
        // The state root as each platform names it.
        let state_root = if cfg!(windows) {
            root.join("local")
        } else {
            root.join("state")
        };

        let mut daemon = DaemonGuard(
            Command::new(env!("CARGO_BIN_EXE_lasterm-agent"))
                .args(["--daemon", "--socket", &socket])
                .args(channel_args)
                .env("XDG_STATE_HOME", root.join("state"))
                .env("XDG_CONFIG_HOME", root.join("config"))
                .env("LOCALAPPDATA", root.join("local"))
                .env("APPDATA", root.join("roaming"))
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .expect("spawn daemon"),
        );

        let logs = state_root.join(expected).join("logs");
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        while !logs.is_dir() {
            assert!(
                tokio::time::Instant::now() < deadline,
                "no daemon log directory at {}",
                logs.display()
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(
            !state_root.join(other).exists(),
            "the daemon touched {}",
            state_root.join(other).display()
        );

        daemon.start_kill().ok();
        daemon.wait().await.ok();
        let _ = std::fs::remove_dir_all(&root);
    }
}

// ---------------------------------------------------------------------------
// `--attach`: the relay a hub runs over an exec channel (#755)
// ---------------------------------------------------------------------------

/// Run `--attach` against `fixture`'s endpoint with `extra` arguments, every
/// stream piped.
fn spawn_relay(fixture: &StopFixture, extra: &[&str]) -> Child {
    fixture
        .agent("--attach")
        .args(extra)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .expect("spawn relay")
}

/// The relay's exit status, stderr lines and stdout, once it has exited.
async fn relay_end(relay: Child, within: Duration) -> (i32, Vec<String>, Vec<u8>) {
    let output = tokio::time::timeout(within, relay.wait_with_output())
        .await
        .expect("relay did not exit in time")
        .expect("relay output");
    let stderr = String::from_utf8(output.stderr).expect("stderr is UTF-8");
    (
        output.status.code().expect("relay exit status"),
        stderr.lines().map(str::to_owned).collect(),
        output.stdout,
    )
}

/// AC-R1, AC-R9: what a hub writes reaches the daemon, and what the daemon
/// says comes back, through the relay alone; its stderr carries `start` and
/// nothing once connected. Mutations: a relay that drops stdin (no
/// CHANNEL_STATE_END), one that copies one way only (no HELLO), one that logs
/// once connected.
#[tokio::test]
async fn relay_carries_hello_and_auth_both_ways() {
    let fixture = StopFixture::new("relay-both");
    let _daemon = fixture.spawn_daemon();
    let mut relay = spawn_relay(&fixture, &["--wait", "5000"]);
    let mut stdin = relay.stdin.take().expect("relay stdin");
    let mut stdout = relay.stdout.take().expect("relay stdout");

    let hello = read_frame_timeout(&mut stdout, 10).await;
    assert_eq!(hello["type"].as_str(), Some("HELLO"), "{hello:?}");
    write_frame(
        &mut stdin,
        &msgmap(vec![
            ("type", sv("AUTH")),
            ("token", sv("")),
            ("hub_key", sv("relay-test-hub-key")),
        ]),
    )
    .await;
    let answer = read_frame_timeout(&mut stdout, 10).await;
    assert_eq!(
        answer["type"].as_str(),
        Some("CHANNEL_STATE_END"),
        "{answer:?}"
    );

    drop(stdin);
    drop(stdout);
    let (status, stderr, _) = relay_end(relay, Duration::from_secs(10)).await;
    assert_eq!(status, 0);
    assert_eq!(stderr, vec!["lasterm-attach: start".to_owned()]);
}

/// AC-R2, AC-R9. Mutation: every failure exiting 1, or no outcome marker.
#[tokio::test]
async fn relay_exits_3_when_nothing_listens() {
    let fixture = StopFixture::new("relay-none");
    let relay = spawn_relay(&fixture, &[]);
    let (status, stderr, stdout) = relay_end(relay, Duration::from_secs(10)).await;
    assert_eq!(status, 3, "{stderr:?}");
    assert_eq!(
        stderr.len(),
        3,
        "start, the marker, the human line: {stderr:?}"
    );
    assert_eq!(stderr[0], "lasterm-attach: start");
    assert_eq!(stderr[1], "lasterm-attach: nothing-listens");
    assert!(stdout.is_empty());
}

/// AC-R2 on a socket file a dead daemon left: ECONNREFUSED is nothing
/// listening too, so the hub may start one. Mutation: ECONNREFUSED as failed.
#[cfg(unix)]
#[tokio::test]
async fn relay_exits_3_on_a_socket_nobody_listens_on() {
    let fixture = StopFixture::new("relay-stale");
    drop(std::os::unix::net::UnixListener::bind(&fixture.socket).expect("bind"));
    assert!(std::path::Path::new(&fixture.socket).exists());
    let relay = spawn_relay(&fixture, &[]);
    let (status, stderr, stdout) = relay_end(relay, Duration::from_secs(10)).await;
    assert_eq!(status, 3, "{stderr:?}");
    assert_eq!(
        stderr.len(),
        3,
        "start, the marker, the human line: {stderr:?}"
    );
    assert_eq!(stderr[0], "lasterm-attach: start");
    assert_eq!(stderr[1], "lasterm-attach: nothing-listens");
    assert!(stdout.is_empty());
}

/// AC-R3. Mutation: `--wait` ignored.
#[tokio::test]
async fn relay_waits_for_a_late_listener() {
    let fixture = StopFixture::new("relay-late");
    let mut relay = spawn_relay(&fixture, &["--wait", "5000"]);
    tokio::time::sleep(Duration::from_millis(300)).await;
    let _daemon = fixture.spawn_daemon();
    let mut stdout = relay.stdout.take().expect("relay stdout");
    let hello = read_frame_timeout(&mut stdout, 10).await;
    assert_eq!(hello["type"].as_str(), Some("HELLO"), "{hello:?}");
}

/// AC-R3 / expires. Mutation: retrying for ever.
#[tokio::test]
async fn relay_wait_gives_up() {
    let fixture = StopFixture::new("relay-gives-up");
    let overall = tokio::time::Instant::now() + Duration::from_secs(10);
    let mut relay = spawn_relay(&fixture, &["--wait", "500"]);
    let mut lines = BufReader::new(relay.stderr.take().expect("relay stderr")).lines();
    let start = tokio::time::timeout_at(overall, lines.next_line())
        .await
        .expect("relay did not start in time")
        .expect("read relay start");
    assert_eq!(start.as_deref(), Some("lasterm-attach: start"));

    // Measure the retry from its start marker. Process startup shares the
    // overall deadline but does not count towards these five seconds.
    let expires = overall.min(tokio::time::Instant::now() + Duration::from_secs(5));
    let outcome = tokio::time::timeout_at(expires, lines.next_line())
        .await
        .expect("relay never reported its retry outcome")
        .expect("read relay outcome");
    assert_eq!(outcome.as_deref(), Some("lasterm-attach: nothing-listens"));
    let output = tokio::time::timeout_at(expires, relay.wait_with_output())
        .await
        .expect("relay did not exit after its outcome")
        .expect("relay output");
    assert_eq!(output.status.code(), Some(3));
    assert!(output.stdout.is_empty());
}

struct AbortOnDrop(tokio::task::JoinHandle<()>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// A listener of the test's own on `fixture`'s endpoint, for one client.
#[cfg(unix)]
fn accept_one(
    fixture: &StopFixture,
) -> (
    tokio::sync::oneshot::Receiver<tokio::net::UnixStream>,
    AbortOnDrop,
) {
    let listener = tokio::net::UnixListener::bind(&fixture.socket).expect("bind test listener");
    let (tx, rx) = tokio::sync::oneshot::channel();
    let task = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.expect("accept");
        let _ = tx.send(stream);
    });
    (rx, AbortOnDrop(task))
}

#[cfg(windows)]
fn accept_one(
    fixture: &StopFixture,
) -> (
    tokio::sync::oneshot::Receiver<tokio::net::windows::named_pipe::NamedPipeServer>,
    AbortOnDrop,
) {
    let server = tokio::net::windows::named_pipe::ServerOptions::new()
        .first_pipe_instance(true)
        .create(&fixture.socket)
        .expect("create test pipe");
    let (tx, rx) = tokio::sync::oneshot::channel();
    let task = tokio::spawn(async move {
        server.connect().await.expect("accept");
        let _ = tx.send(server);
    });
    (rx, AbortOnDrop(task))
}

/// AC-R4 / stdin-eof: every byte written before stdin ends reaches the
/// endpoint, then the endpoint ends. Mutations: a half-close only (a Windows
/// pipe never sees it), a relay waiting for the endpoint, one dropping its
/// last buffer.
#[tokio::test]
async fn relay_ends_when_the_hub_side_closes() {
    let fixture = StopFixture::new("relay-eof");
    let (accepted, _guard) = accept_one(&fixture);
    let mut relay = spawn_relay(&fixture, &["--wait", "5000"]);
    let mut endpoint = tokio::time::timeout(Duration::from_secs(10), accepted)
        .await
        .expect("relay connected in time")
        .expect("accepted");
    let pattern: Vec<u8> = (0..65_536u32).map(|i| (i % 251) as u8).collect();
    let mut stdin = relay.stdin.take().expect("relay stdin");
    let writer = tokio::spawn(async move {
        stdin.write_all(&pattern).await.expect("write pattern");
        drop(stdin);
        pattern
    });
    let mut received = Vec::new();
    let _ = tokio::time::timeout(Duration::from_secs(5), endpoint.read_to_end(&mut received))
        .await
        .expect("end-of-stream within the bound");
    let pattern = writer.await.expect("writer");
    assert_eq!(received.len(), 65_536);
    assert!(received == pattern, "the bytes changed on the way");
    let (status, _, _) = relay_end(relay, Duration::from_secs(5)).await;
    assert_eq!(status, 0);
}

/// AC-R4 / endpoint-ends. Mutation: a relay that waits for stdin.
#[tokio::test]
async fn relay_ends_when_the_daemon_side_closes() {
    let fixture = StopFixture::new("relay-gone");
    let (accepted, _guard) = accept_one(&fixture);
    let mut relay = spawn_relay(&fixture, &["--wait", "5000"]);
    let mut endpoint = tokio::time::timeout(Duration::from_secs(10), accepted)
        .await
        .expect("relay connected in time")
        .expect("accepted");
    endpoint.write_all(b"last words").await.expect("write");
    endpoint.flush().await.expect("flush");
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        let raw = endpoint.as_raw_handle() as usize;
        tokio::task::spawn_blocking(move || unsafe {
            windows_sys::Win32::Storage::FileSystem::FlushFileBuffers(raw as _)
        })
        .await
        .expect("flush pipe");
    }
    drop(endpoint);
    // stdin stays open: held here until the relay has exited.
    let stdin = relay.stdin.take();
    let (status, _, stdout) = relay_end(relay, Duration::from_secs(5)).await;
    drop(stdin);
    assert_eq!(status, 0);
    assert_eq!(stdout, b"last words");
}

/// AC-R5. Mutation: denied folded into 1.
#[cfg(unix)]
#[tokio::test]
async fn relay_exits_4_on_denied_endpoint() {
    if unsafe { libc::geteuid() } == 0 {
        eprintln!("skipped: root searches any directory");
        return;
    }
    use std::os::unix::fs::PermissionsExt;
    let fixture = StopFixture::new("relay-denied");
    let _listener = std::os::unix::net::UnixListener::bind(&fixture.socket).expect("bind");
    /// Gives the directory its mode back whatever fails, so it can be removed.
    struct Searchable<'a>(&'a std::path::Path);
    impl Drop for Searchable<'_> {
        fn drop(&mut self) {
            let _ = std::fs::set_permissions(self.0, std::fs::Permissions::from_mode(0o700));
        }
    }
    std::fs::set_permissions(&fixture.dir, std::fs::Permissions::from_mode(0o000)).expect("chmod");
    let _searchable = Searchable(&fixture.dir);
    let relay = spawn_relay(&fixture, &[]);
    let (status, stderr, _) = relay_end(relay, Duration::from_secs(10)).await;
    assert_eq!(status, 4, "{stderr:?}");
    assert_eq!(
        stderr.len(),
        3,
        "start, the marker, the human line: {stderr:?}"
    );
    assert_eq!(stderr[0], "lasterm-attach: start");
    assert_eq!(stderr[1], "lasterm-attach: denied");
}

/// AC-R6: without `--socket`, the relay goes where `--daemon` listens for the
/// same channel. Every variable a default endpoint is made of points at the
/// fixture, so nothing of the developer's is reached. Mutation: an attach that
/// always resolves the release channel.
#[tokio::test]
async fn attach_default_endpoint_follows_the_channel() {
    let fixture = StopFixture::new("relay-default");
    let user = format!("lasterm-test-{}", ulid::Ulid::generate());
    let output = Command::new(env!("CARGO_BIN_EXE_lasterm-agent"))
        .args(["--attach", "--channel", "dev"])
        .env("XDG_STATE_HOME", &fixture.dir)
        .env("XDG_CONFIG_HOME", &fixture.dir)
        .env("LOCALAPPDATA", &fixture.dir)
        .env("APPDATA", &fixture.dir)
        .env("USERNAME", &user)
        .output()
        .await
        .expect("run relay");
    let stderr = String::from_utf8(output.stderr).expect("UTF-8");
    let expected = if cfg!(windows) {
        format!(r"\\.\pipe\lasterm-dev-agent-{user}")
    } else {
        fixture
            .dir
            .join("lasterm-dev")
            .join("agent.socket")
            .to_string_lossy()
            .into_owned()
    };
    assert!(
        stderr.contains(&format!("nothing listens on {expected}")),
        "{stderr}"
    );
}

/// AC-R7: a pipe that exists with no free instance is not "nothing listens",
/// which would have the hub start a second daemon. Mutation: busy as 3.
#[cfg(windows)]
#[tokio::test]
async fn relay_busy_pipe_is_not_nothing_listens() {
    use tokio::net::windows::named_pipe::{ClientOptions, ServerOptions};
    let fixture = StopFixture::new("relay-busy");
    let server = ServerOptions::new()
        .first_pipe_instance(true)
        .create(&fixture.socket)
        .expect("create test pipe");
    // Its only instance, taken.
    let _holder = ClientOptions::new()
        .open(&fixture.socket)
        .expect("occupy the pipe");
    let started = std::time::Instant::now();
    let relay = spawn_relay(&fixture, &["--wait", "0"]);
    let (status, stderr, _) = relay_end(relay, Duration::from_secs(10)).await;
    drop(server);
    assert_eq!(status, 6, "{stderr:?}");
    assert_eq!(
        stderr.len(),
        3,
        "start, the marker, the human line: {stderr:?}"
    );
    assert_eq!(stderr[0], "lasterm-attach: start");
    assert_eq!(stderr[1], "lasterm-attach: busy");
    assert!(
        started.elapsed() >= Duration::from_millis(1_800),
        "{:?}",
        started.elapsed()
    );
}

/// AC-R7 / freed: a busy pipe is tried again for as long as `--wait` says.
/// Mutations: a relay that sleeps then gives up, or caps the wait at 2 s.
#[cfg(windows)]
#[tokio::test]
async fn relay_retries_a_busy_pipe() {
    use tokio::net::windows::named_pipe::{ClientOptions, ServerOptions};
    let fixture = StopFixture::new("relay-freed");
    let first = ServerOptions::new()
        .first_pipe_instance(true)
        .create(&fixture.socket)
        .expect("create test pipe");
    let _holder = ClientOptions::new()
        .open(&fixture.socket)
        .expect("occupy the pipe");
    let mut relay = spawn_relay(&fixture, &["--wait", "6000"]);
    tokio::time::sleep(Duration::from_secs(3)).await;
    let mut second = ServerOptions::new()
        .create(&fixture.socket)
        .expect("second instance");
    tokio::time::timeout(Duration::from_secs(5), second.connect())
        .await
        .expect("relay connected in time")
        .expect("connect");
    second.write_all(b"freed").await.expect("write");
    let mut stdout = relay.stdout.take().expect("relay stdout");
    let mut got = [0u8; 5];
    tokio::time::timeout(Duration::from_secs(5), stdout.read_exact(&mut got))
        .await
        .expect("bytes in time")
        .expect("read");
    assert_eq!(&got, b"freed");
    drop(first);
}

/// A default endpoint that cannot be resolved is an outcome the relay says,
/// after `start`, not silence a hub would read as an agent without
/// `--attach`. Mutation: resolving before `start`.
#[cfg(unix)]
#[tokio::test]
async fn relay_says_why_it_has_no_endpoint() {
    let output = Command::new(env!("CARGO_BIN_EXE_lasterm-agent"))
        .arg("--attach")
        .env_remove("HOME")
        .env_remove("XDG_STATE_HOME")
        .output()
        .await
        .expect("run relay");
    let stderr = String::from_utf8(output.stderr).expect("UTF-8");
    let lines: Vec<&str> = stderr.lines().collect();
    assert_eq!(output.status.code(), Some(1), "{stderr}");
    assert_eq!(lines.first(), Some(&"lasterm-attach: start"), "{stderr}");
    assert!(
        lines
            .get(1)
            .is_some_and(|line| line.starts_with("lasterm-attach: failed ")),
        "{stderr}"
    );
}

/// What the daemon sends that cannot reach stdout makes the relay exit 1, not
/// 0. Mutation: every end reported as 0.
#[cfg(unix)]
#[tokio::test]
async fn relay_fails_when_it_cannot_deliver_the_daemons_bytes() {
    let fixture = StopFixture::new("relay-full");
    let _daemon = fixture.spawn_daemon();
    let full = std::fs::OpenOptions::new()
        .write(true)
        .open("/dev/full")
        .expect("open /dev/full");
    let mut relay = fixture
        .agent("--attach")
        .args(["--wait", "5000"])
        .stdin(std::process::Stdio::piped())
        .stdout(full)
        .stderr(std::process::Stdio::piped())
        .spawn()
        .expect("spawn relay");
    let _stdin = relay.stdin.take();
    let status = tokio::time::timeout(Duration::from_secs(10), relay.wait())
        .await
        .expect("relay exited in time")
        .expect("relay status");
    assert_eq!(status.code(), Some(1));
}

// ---------------------------------------------------------------------------
// `--daemon --detach` and the Windows idle timeout (#755)
// ---------------------------------------------------------------------------

/// Whether the detach tests run here. They start daemons outside every job,
/// so they run only with `LASTERM_TEST_DETACH=1`: CI's Windows agent tests
/// and a windows-sandbox run, never a developer's session. Under CI without
/// it they fail, so that a green CI run means they ran.
#[cfg(windows)]
fn detach_tests_run(test: &str) -> bool {
    if std::env::var("LASTERM_TEST_DETACH").is_ok_and(|value| value == "1") {
        return true;
    }
    assert!(
        std::env::var_os("CI").is_none(),
        "detach tests must run in CI: {test} needs LASTERM_TEST_DETACH=1"
    );
    eprintln!(
        "skipping {test}: the detach tests run only with LASTERM_TEST_DETACH=1 (CI, windows-sandbox)"
    );
    false
}

#[cfg(windows)]
mod detach {
    use super::*;
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, ERROR_FILE_NOT_FOUND, HANDLE, INVALID_HANDLE_VALUE,
    };
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Thread32First, Thread32Next, TH32CS_SNAPTHREAD, THREADENTRY32,
    };
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_BREAKAWAY_OK, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Pipes::WaitNamedPipeW;
    use windows_sys::Win32::System::Threading::{
        OpenThread, ResumeThread, CREATE_SUSPENDED, THREAD_SUSPEND_RESUME,
    };

    /// A job like a Win32-OpenSSH session's: its last handle closing kills
    /// what runs in it, and breaking away is allowed or not.
    pub(super) struct Job(HANDLE);

    // The handle is used from the blocking task that runs the launcher.
    unsafe impl Send for Job {}

    impl Job {
        pub(super) fn new(breakaway_ok: bool) -> Self {
            // SAFETY: a new anonymous job, and limits this function owns.
            unsafe {
                let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                assert!(!job.is_null(), "CreateJobObjectW failed");
                let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
                limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
                    | if breakaway_ok {
                        JOB_OBJECT_LIMIT_BREAKAWAY_OK
                    } else {
                        0
                    };
                let set = SetInformationJobObject(
                    job,
                    JobObjectExtendedLimitInformation,
                    (&raw const limits).cast(),
                    std::mem::size_of_val(&limits) as u32,
                );
                assert!(set != 0, "SetInformationJobObject failed");
                Self(job)
            }
        }

        /// Run `command` in this job from its first instruction, to its end.
        pub(super) fn run(&self, mut command: std::process::Command) -> std::process::Output {
            use std::os::windows::process::CommandExt;
            let child = command
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped())
                .creation_flags(CREATE_SUSPENDED)
                .spawn()
                .expect("spawn the agent suspended");
            // SAFETY: the child's process handle, valid while `child` lives.
            let assigned =
                unsafe { AssignProcessToJobObject(self.0, child.as_raw_handle() as HANDLE) };
            assert!(assigned != 0, "AssignProcessToJobObject failed");
            resume_threads(child.id());
            child.wait_with_output().expect("the agent's output")
        }
    }

    impl Drop for Job {
        fn drop(&mut self) {
            // SAFETY: the job handle this value owns; closing the last one
            // kills what is still in the job.
            unsafe { CloseHandle(self.0) };
        }
    }

    fn resume_threads(pid: u32) {
        // SAFETY: a thread snapshot walked with an entry this function owns,
        // and thread handles closed after use.
        unsafe {
            let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
            assert!(snapshot != INVALID_HANDLE_VALUE, "thread snapshot failed");
            let mut entry: THREADENTRY32 = std::mem::zeroed();
            entry.dwSize = std::mem::size_of::<THREADENTRY32>() as u32;
            let mut resumed = 0;
            let mut more = Thread32First(snapshot, &mut entry) != 0;
            while more {
                if entry.th32OwnerProcessID == pid {
                    let thread = OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID);
                    if !thread.is_null() {
                        ResumeThread(thread);
                        CloseHandle(thread);
                        resumed += 1;
                    }
                }
                more = Thread32Next(snapshot, &mut entry) != 0;
            }
            CloseHandle(snapshot);
            assert!(resumed > 0, "no thread of process {pid} resumed");
        }
    }

    /// Whether a pipe of that name exists, without connecting to it: a
    /// connection would count as a hub and keep an idle daemon up.
    pub(super) fn pipe_exists(name: &str) -> bool {
        let wide: Vec<u16> = name.encode_utf16().chain([0]).collect();
        // SAFETY: a NUL-terminated name this function owns.
        unsafe { WaitNamedPipeW(wide.as_ptr(), 1) != 0 || GetLastError() != ERROR_FILE_NOT_FOUND }
    }

    /// `--daemon --detach` on `fixture`'s pipe, with `idle_timeout` seconds.
    pub(super) fn detach_command(
        fixture: &StopFixture,
        idle_timeout: &str,
    ) -> std::process::Command {
        detach_command_with(fixture, idle_timeout, &[])
    }

    /// The same, with `extra` arguments after the others.
    pub(super) fn detach_command_with(
        fixture: &StopFixture,
        idle_timeout: &str,
        extra: &[&str],
    ) -> std::process::Command {
        let mut command = std::process::Command::new(env!("CARGO_BIN_EXE_lasterm-agent"));
        command
            .args(["--daemon", "--detach", "--socket", &fixture.socket])
            .args(["--idle-timeout", idle_timeout])
            .args(extra)
            .env("XDG_STATE_HOME", &fixture.dir)
            .env("XDG_CONFIG_HOME", &fixture.dir)
            .env("LOCALAPPDATA", &fixture.dir)
            .env("APPDATA", &fixture.dir);
        command
    }

    /// Stops the fixture's daemon, if one runs, through `--stop` and the
    /// fixture's own profile.
    pub(super) struct StopOnDrop<'a>(pub(super) &'a StopFixture);

    impl Drop for StopOnDrop<'_> {
        fn drop(&mut self) {
            let _ = std::process::Command::new(env!("CARGO_BIN_EXE_lasterm-agent"))
                .args(["--stop", "--socket", &self.0.socket])
                .env("XDG_STATE_HOME", &self.0.dir)
                .env("XDG_CONFIG_HOME", &self.0.dir)
                .env("LOCALAPPDATA", &self.0.dir)
                .env("APPDATA", &self.0.dir)
                .output();
        }
    }

    /// The lines of a launcher's stderr.
    pub(super) fn stderr_lines(output: &std::process::Output) -> Vec<String> {
        String::from_utf8_lossy(&output.stderr)
            .lines()
            .map(str::to_owned)
            .collect()
    }

    /// A relay that sent AUTH and read the channel state: the live relay, its
    /// two pipes, and the frames before CHANNEL_STATE_END.
    pub(super) async fn authenticated_relay(
        fixture: &StopFixture,
    ) -> (Child, ChildStdin, ChildStdout, Vec<rmpv::Value>) {
        let mut relay = spawn_relay(fixture, &["--wait", "10000"]);
        let mut stdin = relay.stdin.take().expect("relay stdin");
        let mut stdout = relay.stdout.take().expect("relay stdout");
        let hello = read_frame_timeout(&mut stdout, 15).await;
        assert_eq!(hello["type"].as_str(), Some("HELLO"), "{hello:?}");
        write_frame(
            &mut stdin,
            &msgmap(vec![
                ("type", sv("AUTH")),
                ("token", sv("")),
                ("hub_key", sv("detach-test-hub-key")),
            ]),
        )
        .await;
        let mut state = Vec::new();
        loop {
            let frame = read_frame_timeout(&mut stdout, 10).await;
            if frame["type"].as_str() == Some("CHANNEL_STATE_END") {
                break;
            }
            state.push(frame);
        }
        (relay, stdin, stdout, state)
    }
}

/// AC-D1: a daemon started with `--detach` inside a job that allows breaking
/// away outlives the job. Mutation: no breakaway flag (the daemon dies with
/// the job), or a daemon inheriting the launcher's stdio (the launcher's
/// output never ends).
#[cfg(windows)]
#[tokio::test]
async fn detach_survives_the_job() {
    if !detach_tests_run("detach_survives_the_job") {
        return;
    }
    let fixture = StopFixture::new("detach-survives");
    let _stop = detach::StopOnDrop(&fixture);
    let job = detach::Job::new(true);
    let launch = detach::detach_command(&fixture, "60");
    let output = tokio::time::timeout(
        Duration::from_secs(20),
        tokio::task::spawn_blocking(move || {
            let output = job.run(launch);
            drop(job);
            output
        }),
    )
    .await
    .expect("the launcher's output ended")
    .expect("launcher task");
    assert_eq!(output.status.code(), Some(0), "{output:?}");
    assert_eq!(
        detach::stderr_lines(&output),
        vec!["lasterm-detach: started"]
    );

    let mut relay = spawn_relay(&fixture, &["--wait", "10000"]);
    let mut stdout = relay.stdout.take().expect("relay stdout");
    let hello = read_frame_timeout(&mut stdout, 15).await;
    assert_eq!(hello["type"].as_str(), Some("HELLO"), "{hello:?}");
}

/// AC-D1, launched as a hub launches it on a Windows host: by PowerShell's
/// `Process.Start`, with nothing redirected, under a parent whose output is a
/// pipe, as an SSH exec channel is. The launcher's output must end once it has
/// said `started`, while the daemon runs on. Mutation: a daemon that inherits
/// the launcher's handles holds the pipe open (seen on Win32-OpenSSH, V2).
#[cfg(windows)]
#[tokio::test]
async fn detach_lets_a_powershell_launch_end() {
    if !detach_tests_run("detach_lets_a_powershell_launch_end") {
        return;
    }
    let fixture = StopFixture::new("detach-powershell");
    let _stop = detach::StopOnDrop(&fixture);
    let script = format!(
        "$c=[Diagnostics.Process]::Start([Diagnostics.ProcessStartInfo]@{{FileName='{}';\
         Arguments='--daemon --detach --socket {} --idle-timeout 60';UseShellExecute=$false}});\
         $c.WaitForExit();exit $c.ExitCode",
        env!("CARGO_BIN_EXE_lasterm-agent"),
        fixture.socket
    );
    let mut launch = std::process::Command::new("powershell.exe");
    launch
        .args(["-NoProfile", "-NonInteractive", "-Command", &script])
        .env("XDG_STATE_HOME", &fixture.dir)
        .env("XDG_CONFIG_HOME", &fixture.dir)
        .env("LOCALAPPDATA", &fixture.dir)
        .env("APPDATA", &fixture.dir);
    // Inside a job that allows breaking away, as a Win32-OpenSSH session's.
    let job = detach::Job::new(true);
    let output = tokio::time::timeout(
        Duration::from_secs(30),
        tokio::task::spawn_blocking(move || job.run(launch)),
    )
    .await
    .expect("the launch's output ended while its daemon runs")
    .expect("launch task");
    assert_eq!(output.status.code(), Some(0), "{output:?}");
    assert!(
        detach::stderr_lines(&output).contains(&"lasterm-detach: started".to_owned()),
        "{output:?}"
    );
    pipe_appears(&fixture).await;
}

/// AC-D3, through the binary: on POSIX `--daemon --detach` is a usage error
/// with its line, and starts nothing. Mutation: a POSIX agent that accepts
/// the flag and runs a daemon in the foreground (the bounded wait fails).
#[cfg(unix)]
#[tokio::test]
async fn detach_is_refused_on_posix() {
    let fixture = StopFixture::new("detach-posix");
    let output = tokio::time::timeout(
        Duration::from_secs(10),
        fixture
            .agent("--daemon")
            .arg("--detach")
            .stdin(std::process::Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .expect("--detach exits at once on POSIX")
    .expect("run the agent");
    assert_eq!(output.status.code(), Some(2), "{output:?}");
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("--detach is for Windows; a POSIX launch detaches through the shell"),
        "{stderr}"
    );
    assert!(!std::path::Path::new(&fixture.socket).exists());
}

/// AC-D2: a job that forbids breaking away gives exit 5 and its line, and no
/// daemon, looked for while the job still lives (its close would kill one
/// started inside it). Mutation: that refusal classified as 1.
#[cfg(windows)]
#[tokio::test]
async fn detach_refused_without_breakaway() {
    if !detach_tests_run("detach_refused_without_breakaway") {
        return;
    }
    let fixture = StopFixture::new("detach-refused");
    let _stop = detach::StopOnDrop(&fixture);
    let job = detach::Job::new(false);
    let launch = detach::detach_command(&fixture, "60");
    let (output, job) = tokio::task::spawn_blocking(move || (job.run(launch), job))
        .await
        .expect("launcher task");
    assert_eq!(output.status.code(), Some(5), "{output:?}");
    assert_eq!(
        detach::stderr_lines(&output),
        vec![
            "lasterm-detach: breakaway-refused",
            "this SSH session's job does not allow a process to break away; the daemon would end with the connection",
        ]
    );
    // A second for a daemon that would still be binding.
    let relay = spawn_relay(&fixture, &["--wait", "1000"]);
    let (status, stderr, _) = relay_end(relay, Duration::from_secs(10)).await;
    assert_eq!(status, 3, "{stderr:?}");
    drop(job);
}

/// Start a detached daemon with `idle_timeout`, launched inside a job that
/// allows breaking away, as a Win32-OpenSSH session's does. The job the test
/// itself may run in need not allow it (a CI runner's does not).
#[cfg(windows)]
fn start_detached(fixture: &StopFixture, idle_timeout: &str) {
    let job = detach::Job::new(true);
    let output = job.run(detach::detach_command(fixture, idle_timeout));
    drop(job);
    assert_eq!(output.status.code(), Some(0), "{output:?}");
}

/// Wait until the fixture's pipe exists, as the daemon binds it.
#[cfg(windows)]
async fn pipe_appears(fixture: &StopFixture) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while !detach::pipe_exists(&fixture.socket) {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the daemon never listened"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// AC-D4 / expires: a detached daemon holding nothing, with no hub, exits
/// after its idle timeout. Mutation: today's warning-and-ignore, or a
/// launcher that drops `--idle-timeout`.
#[cfg(windows)]
#[tokio::test]
async fn windows_idle_daemon_exits() {
    if !detach_tests_run("windows_idle_daemon_exits") {
        return;
    }
    let fixture = StopFixture::new("idle-exits");
    let _stop = detach::StopOnDrop(&fixture);
    start_detached(&fixture, "2");
    pipe_appears(&fixture).await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    while detach::pipe_exists(&fixture.socket) {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the idle daemon still listens after 15 s"
        );
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

/// `--detach` passes all its other arguments on to the daemon: here the log
/// format, which the daemon's log then shows. Mutation: a launcher that
/// passes on only the socket and the timeout (the log stays JSON lines).
#[cfg(windows)]
#[tokio::test]
async fn detach_passes_its_arguments_on() {
    if !detach_tests_run("detach_passes_its_arguments_on") {
        return;
    }
    let fixture = StopFixture::new("detach-arguments");
    let _stop = detach::StopOnDrop(&fixture);
    let job = detach::Job::new(true);
    let output = job.run(detach::detach_command_with(
        &fixture,
        "60",
        &["--log-level", "info", "--format", "text"],
    ));
    drop(job);
    assert_eq!(output.status.code(), Some(0), "{output:?}");
    pipe_appears(&fixture).await;

    let logs = fixture.dir.join("lasterm").join("logs");
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    let first_line = loop {
        let line = std::fs::read_dir(&logs).ok().and_then(|entries| {
            entries
                .flatten()
                .filter(|entry| {
                    entry
                        .file_name()
                        .to_string_lossy()
                        .starts_with("agent-daemon")
                })
                .find_map(|entry| {
                    std::fs::read_to_string(entry.path())
                        .ok()
                        .and_then(|text| text.lines().next().map(str::to_owned))
                })
        });
        if let Some(line) = line {
            break line;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "no daemon log line in {}",
            logs.display()
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    };
    assert!(
        !first_line.trim_start().starts_with('{'),
        "the daemon logged JSON lines, not text: {first_line}"
    );
}

/// AC-D4 / connected-hub-keeps: a hub connected keeps an idle daemon up.
/// Mutation: an expiry that ignores connections.
#[cfg(windows)]
#[tokio::test]
async fn windows_idle_daemon_kept_by_a_connection() {
    if !detach_tests_run("windows_idle_daemon_kept_by_a_connection") {
        return;
    }
    let fixture = StopFixture::new("idle-connection");
    let _stop = detach::StopOnDrop(&fixture);
    start_detached(&fixture, "2");
    let (_relay, _stdin, _stdout, _) = detach::authenticated_relay(&fixture).await;
    tokio::time::sleep(Duration::from_secs(15)).await;
    assert!(
        detach::pipe_exists(&fixture.socket),
        "the daemon left a connected hub"
    );
}

/// AC-D4, the same condition as POSIX: once its last hub has gone, a daemon
/// that was in use waits a whole timeout again before it exits. Mutation: an
/// idle clock that use never resets (the daemon exits at the first check
/// after its hub leaves).
#[cfg(windows)]
#[tokio::test]
async fn windows_idle_daemon_waits_a_whole_timeout_after_use() {
    if !detach_tests_run("windows_idle_daemon_waits_a_whole_timeout_after_use") {
        return;
    }
    let fixture = StopFixture::new("idle-after-use");
    let _stop = detach::StopOnDrop(&fixture);
    start_detached(&fixture, "4");
    let (relay, stdin, stdout, _) = detach::authenticated_relay(&fixture).await;
    // Past the timeout while in use, so a clock that use does not reset
    // has already run out.
    tokio::time::sleep(Duration::from_secs(6)).await;
    drop(stdin);
    drop(stdout);
    drop(relay);
    let released = tokio::time::Instant::now();

    // Its next check starts the clock, and the one a timeout later ends it:
    // never sooner than 4 s after the release.
    while released.elapsed() < Duration::from_millis(3_600) {
        assert!(
            detach::pipe_exists(&fixture.socket),
            "the daemon exited {} ms after its hub left",
            released.elapsed().as_millis()
        );
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    let deadline = released + Duration::from_secs(15);
    while detach::pipe_exists(&fixture.socket) {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the idle daemon still listens 15 s after its hub left"
        );
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

/// AC-D4 / zero-never: `--idle-timeout 0` never exits on idleness.
#[cfg(windows)]
#[tokio::test]
async fn windows_idle_zero_never_exits() {
    if !detach_tests_run("windows_idle_zero_never_exits") {
        return;
    }
    let fixture = StopFixture::new("idle-zero");
    let _stop = detach::StopOnDrop(&fixture);
    start_detached(&fixture, "0");
    pipe_appears(&fixture).await;
    tokio::time::sleep(Duration::from_secs(15)).await;
    assert!(
        detach::pipe_exists(&fixture.socket),
        "a daemon with no timeout exited"
    );
}

/// AC-D4 / terminal-keeps: a terminal held keeps an idle daemon up once its
/// hub has gone. Mutation: a Windows condition that looks at connections only.
#[cfg(windows)]
#[tokio::test]
async fn windows_idle_daemon_kept_by_a_terminal() {
    if !detach_tests_run("windows_idle_daemon_kept_by_a_terminal") {
        return;
    }
    let fixture = StopFixture::new("idle-terminal");
    let _stop = detach::StopOnDrop(&fixture);
    start_detached(&fixture, "2");
    let (relay, mut stdin, mut stdout, _) = detach::authenticated_relay(&fixture).await;
    write_frame(
        &mut stdin,
        &msgmap(vec![
            ("type", sv("SPAWN")),
            ("request_id", sv("idle-terminal")),
            ("shell", sv("cmd.exe")),
            ("cols", iv(80)),
            ("rows", iv(24)),
            ("env_mode", sv("inherit")),
        ]),
    )
    .await;
    let channel_id = loop {
        let frame = read_frame_timeout(&mut stdout, 10).await;
        if frame["type"].as_str() == Some("SPAWN_OK") {
            break frame["channel_id"].as_str().expect("channel_id").to_owned();
        }
    };
    drop(stdin);
    drop(stdout);
    drop(relay);

    tokio::time::sleep(Duration::from_secs(15)).await;
    assert!(
        detach::pipe_exists(&fixture.socket),
        "the daemon left its terminal"
    );
    let (_relay, _stdin, _stdout, state) = detach::authenticated_relay(&fixture).await;
    assert!(
        state.iter().any(
            |frame| frame["type"].as_str() == Some("AGENT_CHANNEL_STATE")
                && frame["channel_id"].as_str() == Some(channel_id.as_str())
        ),
        "the terminal is not in the channel state: {state:?}"
    );
}

// ---------------------------------------------------------------------------
// Detailed logging, which a hub turns on and off (#1339)
// ---------------------------------------------------------------------------

/// A hub's end of an agent: its frames are read as they come, so that nothing
/// a test does not look at holds the agent back.
struct Hub {
    child: Child,
    stdin: Option<ChildStdin>,
    frames: std::sync::Arc<std::sync::Mutex<Vec<rmpv::Value>>>,
    /// Reading stops while it is false.
    reading: tokio::sync::watch::Sender<bool>,
}

impl Hub {
    fn over(mut child: Child) -> Self {
        let stdin = child.stdin.take();
        let mut stdout = child.stdout.take().expect("the agent's stdout is piped");
        let frames = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let (reading, mut may_read) = tokio::sync::watch::channel(true);
        let read = std::sync::Arc::clone(&frames);
        tokio::spawn(async move {
            loop {
                if may_read.wait_for(|reading| *reading).await.is_err() {
                    return;
                }
                let mut len = [0u8; 4];
                if stdout.read_exact(&mut len).await.is_err() {
                    return;
                }
                let mut payload = vec![0u8; u32::from_le_bytes(len) as usize];
                if stdout.read_exact(&mut payload).await.is_err() {
                    return;
                }
                let frame = rmp_serde::from_slice(&payload).expect("decode msgpack frame");
                read.lock().unwrap().push(frame);
            }
        });
        Self {
            child,
            stdin,
            frames,
            reading,
        }
    }

    /// A hub of `key` on the fixture's daemon, past AUTH.
    async fn on_daemon(fixture: &StopFixture, key: &str) -> Self {
        let mut hub = Self::over(spawn_relay(fixture, &["--wait", "10000"]));
        hub.send(vec![
            ("type", sv("AUTH")),
            ("token", sv("")),
            ("hub_key", sv(key)),
        ])
        .await;
        hub.until("its channel list", |frame| {
            frame["type"].as_str() == Some("CHANNEL_STATE_END")
        })
        .await;
        hub
    }

    async fn send(&mut self, message: Vec<(&str, rmpv::Value)>) {
        write_frame(self.stdin.as_mut().unwrap(), &msgmap(message)).await;
    }

    async fn wish(&mut self, level: &str, remaining_ms: i64) {
        self.send(vec![
            ("type", sv("LOG_DETAIL")),
            ("level", sv(level)),
            ("remaining_ms", iv(remaining_ms)),
        ])
        .await;
        self.settled().await;
    }

    async fn off(&mut self) {
        self.send(vec![("type", sv("LOG_DETAIL")), ("level", sv("off"))])
            .await;
        self.settled().await;
    }

    /// Wait until the agent has dealt with everything sent so far.
    async fn settled(&mut self) {
        static ASKED: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let ts = format!(
            "settled-{}",
            ASKED.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        );
        self.send(vec![("type", sv("HEARTBEAT")), ("ts", sv(&ts))])
            .await;
        self.until("a heartbeat's answer", |frame| {
            frame["type"].as_str() == Some("HEARTBEAT_ACK") && frame["ts"].as_str() == Some(&ts)
        })
        .await;
    }

    async fn until(&self, what: &str, found: impl Fn(&rmpv::Value) -> bool) -> rmpv::Value {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
        loop {
            if let Some(frame) = self
                .frames
                .lock()
                .unwrap()
                .iter()
                .find(|frame| found(frame))
            {
                return frame.clone();
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "timed out waiting for {what}; got {:?}, titles {:?}, printed {:?}",
                self.types(),
                self.titles(),
                self.all_printed(),
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    fn titles(&self) -> Vec<String> {
        let frames = self.frames.lock().unwrap();
        let titles = frames
            .iter()
            .filter(|frame| frame["type"].as_str() == Some("TITLE_CHANGE"));
        titles.map(|frame| frame["title"].to_string()).collect()
    }

    /// The end of what every terminal printed.
    fn all_printed(&self) -> String {
        let frames = self.frames.lock().unwrap();
        let data: Vec<u8> = frames
            .iter()
            .filter(|frame| frame["type"].as_str() == Some("OUTPUT"))
            .filter_map(|frame| frame["data"].as_slice())
            .flatten()
            .copied()
            .collect();
        String::from_utf8_lossy(&data[data.len().saturating_sub(3_000)..]).into_owned()
    }

    fn types(&self) -> Vec<String> {
        let frames = self.frames.lock().unwrap();
        frames
            .iter()
            .filter_map(|frame| frame["type"].as_str().map(str::to_owned))
            .collect()
    }

    /// Start `shell` as `channel` with `more` in the SPAWN.
    async fn spawn(&mut self, channel: &str, shell: &str, more: Vec<(&str, rmpv::Value)>) {
        let mut message = vec![
            ("type", sv("SPAWN")),
            ("request_id", sv(&new_id())),
            ("channel_id", sv(channel)),
            ("shell", sv(shell)),
            ("cols", iv(100)),
            ("rows", iv(30)),
            ("env_mode", sv("inherit")),
        ];
        message.extend(more);
        self.send(message).await;
    }

    async fn terminal(&mut self) -> String {
        let channel = new_id();
        self.spawn(&channel, test_shell().0, Vec::new()).await;
        self.until("SPAWN_OK", |frame| {
            frame["type"].as_str() == Some("SPAWN_OK")
                && frame["channel_id"].as_str() == Some(&channel)
        })
        .await;
        channel
    }

    async fn input(&mut self, channel: &str, data: &[u8]) {
        self.send(vec![
            ("type", sv("INPUT")),
            ("channel_id", sv(channel)),
            ("data", rmpv::Value::Binary(data.to_vec())),
        ])
        .await;
    }

    async fn line(&mut self, channel: &str, line: &str) {
        self.input(channel, format!("{line}\r").as_bytes()).await;
    }

    /// The frames and bytes `channel` printed, as this hub got them.
    fn output(&self, channel: &str) -> (u64, u64) {
        let frames = self.frames.lock().unwrap();
        let data = frames.iter().filter_map(|frame| output_of(frame, channel));
        data.fold((0, 0), |(count, bytes), data| {
            (count + 1, bytes + data.len() as u64)
        })
    }

    fn printed(&self, channel: &str) -> String {
        let frames = self.frames.lock().unwrap();
        let data: Vec<u8> = frames
            .iter()
            .filter_map(|frame| output_of(frame, channel))
            .flatten()
            .copied()
            .collect();
        String::from_utf8_lossy(&data).into_owned()
    }

    async fn prints(&self, channel: &str, text: &str) {
        // Megabytes on a busy machine take longer than 30 s.
        let deadline = tokio::time::Instant::now() + Duration::from_secs(120);
        while !self.printed(channel).contains(text) {
            assert!(
                tokio::time::Instant::now() < deadline,
                "{text} was not printed: {:?}",
                self.printed(channel)
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    /// Wait until `channel` has printed nothing for a second.
    async fn quiet(&self, channel: &str) {
        let mut last = self.output(channel);
        loop {
            tokio::time::sleep(Duration::from_secs(1)).await;
            let now = self.output(channel);
            if now == last {
                return;
            }
            last = now;
        }
    }

    /// Close the connection.
    async fn leave(mut self) {
        drop(self.stdin.take());
        let _ = tokio::time::timeout(Duration::from_secs(10), self.child.wait()).await;
    }
}

fn output_of<'a>(frame: &'a rmpv::Value, channel: &str) -> Option<&'a [u8]> {
    (frame["type"].as_str() == Some("OUTPUT") && frame["channel_id"].as_str() == Some(channel))
        .then(|| frame["data"].as_slice().expect("OUTPUT carries bytes"))
}

/// A hub's id for a request or a terminal.
fn new_id() -> String {
    ulid::Ulid::generate().to_string()
}

/// A command that sets a variable of the shell, and one that prints it between
/// `<` and `>`: only the same shell can answer the second.
fn remember_and_recall() -> (&'static str, &'static str) {
    if cfg!(windows) {
        ("set KEPT=same-shell", "echo ^<%KEPT%^>")
    } else {
        ("KEPT=same-shell", "echo \"<$KEPT>\"")
    }
}

impl StopFixture {
    fn logs(&self) -> std::path::PathBuf {
        self.dir.join("lasterm").join("logs")
    }

    fn files(&self, prefix: &str) -> Vec<std::path::PathBuf> {
        let mut files: Vec<_> = std::fs::read_dir(self.logs())
            .into_iter()
            .flatten()
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| {
                let name = path.file_name().unwrap().to_str().unwrap();
                name.starts_with(prefix) && name.ends_with(".jsonl")
            })
            .collect();
        files.sort();
        files
    }

    fn detail_text(&self) -> String {
        let files = self.files("agent-detail.");
        files
            .iter()
            .map(|file| std::fs::read_to_string(file).expect("read a detail file"))
            .collect()
    }

    /// The lines of the detail files, oldest first.
    fn detail(&self) -> Vec<DetailLine> {
        let text = self.detail_text();
        // A line still being written has no line feed yet.
        let whole = &text[..text.rfind('\n').map_or(0, |end| end + 1)];
        whole
            .lines()
            .map(|line| DetailLine(serde_json::from_str(line).expect("a JSON line")))
            .collect()
    }

    async fn detail_with(&self, what: &str, found: impl Fn(&DetailLine) -> bool) -> DetailLine {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
        loop {
            if let Some(line) = self.detail().into_iter().find(|line| found(line)) {
                return line;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "no line in the detail: {what}; it holds\n{}",
                self.detail_text()
            );
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    fn usual(&self) -> String {
        let files = self.files("agent-daemon.");
        files
            .iter()
            .map(|file| std::fs::read_to_string(file).expect("read the daemon's log"))
            .collect()
    }

    fn daemon_with(&self, args: &[&str], rust_log: Option<&str>) -> DaemonGuard {
        let mut command = self.agent("--daemon");
        command
            .args(args)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::inherit());
        match rust_log {
            Some(filter) => command.env("RUST_LOG", filter),
            None => command.env_remove("RUST_LOG"),
        };
        DaemonGuard(command.spawn().expect("spawn daemon"))
    }

    async fn end(self, mut daemon: DaemonGuard) {
        let _ = daemon.kill().await;
        self.remove();
    }
}

#[derive(Debug, Clone)]
struct DetailLine(serde_json::Value);

impl DetailLine {
    fn message(&self) -> &str {
        self.0["fields"]["message"].as_str().unwrap()
    }

    fn level(&self) -> &str {
        self.0["level"].as_str().unwrap()
    }

    fn kind(&self) -> &str {
        self.0["fields"]["type"].as_str().unwrap_or_default()
    }

    fn is_about(&self, channel: &str) -> bool {
        self.0["fields"]["channel_id"].as_str() == Some(channel)
    }

    fn number(&self, field: &str) -> u64 {
        self.0["fields"][field].as_u64().unwrap_or_default()
    }

    /// When it was logged, in milliseconds of its UTC day.
    fn at(&self) -> i64 {
        let time = &self.0["timestamp"].as_str().unwrap()[11..23];
        let part = |from: usize, to: usize| time[from..to].parse::<i64>().unwrap();
        ((part(0, 2) * 60 + part(3, 5)) * 60 + part(6, 8)) * 1000 + part(9, 12)
    }

    fn is_count(&self, kind: &str, channel: &str) -> bool {
        self.message().starts_with("messages ") && self.kind() == kind && self.is_about(channel)
    }
}

/// Milliseconds from `from` to `to`, across midnight too.
fn elapsed(from: &DetailLine, to: &DetailLine) -> i64 {
    (to.at() - from.at()).rem_euclid(24 * 3600 * 1000)
}

/// Whether two lines told or counted every 10 seconds are about that far apart.
/// The agent times the 10 s on one clock and stamps a line from another, read
/// apart: the two stamps can be a little less than 10 s apart.
fn about_ten_seconds_apart(from: &DetailLine, to: &DetailLine) -> bool {
    elapsed(from, to) >= 9_000
}

/// The messages and bytes the OUTPUT lines of `channel` count, together.
fn counted_output(lines: &[DetailLine], channel: &str) -> (u64, u64) {
    let counts = lines.iter().filter(|line| line.is_count("OUTPUT", channel));
    counts.fold((0, 0), |(messages, bytes), line| {
        (
            messages + line.number("count"),
            bytes + line.number("bytes"),
        )
    })
}

/// Wait until the detail counts what `expected` gives, and no more.
async fn output_counted(fixture: &StopFixture, channel: &str, expected: (u64, u64)) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    while counted_output(&fixture.detail(), channel) != expected {
        assert!(
            tokio::time::Instant::now() < deadline,
            "counted {:?}, received {expected:?}; the detail holds\n{}",
            counted_output(&fixture.detail(), channel),
            fixture.detail_text()
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// Whether `name` is exactly
/// `agent-detail.<8 digits>T<9 digits>Z.<pid>.<number>.jsonl`.
fn is_detail_name(name: &str) -> bool {
    let parts: Vec<&str> = name.split('.').collect();
    let digits = |text: &str| !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit());
    let [kind, time, pid, number, suffix] = parts[..] else {
        return false;
    };
    kind == "agent-detail"
        && suffix == "jsonl"
        && digits(pid)
        && digits(number)
        && time.len() == 19
        && digits(&time[..8])
        && &time[8..9] == "T"
        && digits(&time[9..18])
        && time.ends_with('Z')
}

/// Its own files are JSON Lines whatever the format of the usual log.
#[tokio::test]
async fn log_detail_starts_and_stops_on_a_running_daemon() {
    let fixture = StopFixture::new("detail-daemon");
    let daemon = fixture.daemon_with(&["--format", "text"], None);
    let mut hub = Hub::on_daemon(&fixture, "hub-a").await;
    let hello = hub.frames.lock().unwrap()[0].clone();
    assert_eq!(hello["logs_dir"].as_str(), fixture.logs().to_str());
    let capabilities = hello["capabilities"].as_array().unwrap();
    assert!(capabilities.contains(&sv("log-detail")), "{hello}");

    let (remember, recall) = remember_and_recall();
    let channel = hub.terminal().await;
    hub.line(&channel, remember).await;
    hub.quiet(&channel).await;
    assert!(fixture.files("agent-detail.").is_empty());

    hub.wish("debug", 60_000).await;
    hub.line(&channel, recall).await;
    hub.prints(&channel, "<same-shell>").await;
    let line = fixture
        .detail_with("the input", |line| line.kind() == "INPUT")
        .await;
    assert_eq!(line.level(), "DEBUG");
    for file in fixture.files("agent-detail.") {
        let name = file.file_name().unwrap().to_str().unwrap();
        assert!(is_detail_name(name), "{name}");
    }

    // The same process, as a connection that comes after is told.
    let list = |hub: &Hub| {
        let frames = hub.frames.lock().unwrap();
        frames
            .iter()
            .find(|frame| frame["type"].as_str() == Some("AGENT_CHANNEL_STATE"))
            .map(|frame| frame["pid"].as_u64().unwrap())
    };
    let mut hub = {
        hub.leave().await;
        Hub::on_daemon(&fixture, "hub-a").await
    };
    let pid = list(&hub).expect("the terminal lives on");
    hub.line(&channel, recall).await;
    hub.prints(&channel, "<same-shell>").await;
    hub.quiet(&channel).await;
    hub.off().await;
    // What was queued at the end is written well within this.
    tokio::time::sleep(Duration::from_secs(1)).await;
    let last = fixture.detail();
    assert!(
        last[last.len() - 1].message().starts_with("messages "),
        "a line after the last counts: {last:?}"
    );
    let ended = fixture.detail_text();
    hub.frames
        .lock()
        .unwrap()
        .retain(|frame| frame["type"].as_str() != Some("OUTPUT"));
    hub.line(&channel, recall).await;
    hub.prints(&channel, "<same-shell>").await;
    hub.quiet(&channel).await;
    hub.leave().await;
    let hub = Hub::on_daemon(&fixture, "hub-a").await;
    assert_eq!(list(&hub), Some(pid));
    // Neither a line nor a count of what it printed since.
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(fixture.detail_text(), ended);
    fixture.end(daemon).await;
}

#[tokio::test]
async fn log_detail_on_stdio_writes_files_not_stderr() {
    let fixture = StopFixture::new("detail-stdio");
    let mut agent = fixture
        .agent("--stdio")
        .env_remove("RUST_LOG")
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .expect("spawn the agent on stdio");
    let mut stderr = agent.stderr.take().unwrap();
    let said = tokio::spawn(async move {
        let mut said = String::new();
        stderr.read_to_string(&mut said).await.unwrap();
        said
    });
    let mut hub = Hub::over(agent);
    let hello = hub
        .until("HELLO", |frame| frame["type"].as_str() == Some("HELLO"))
        .await;
    assert_eq!(hello["logs_dir"].as_str(), fixture.logs().to_str());

    let (remember, recall) = remember_and_recall();
    let channel = hub.terminal().await;
    hub.line(&channel, remember).await;
    hub.wish("debug", 60_000).await;
    hub.line(&channel, recall).await;
    hub.prints(&channel, "<same-shell>").await;
    fixture
        .detail_with("the input", |line| {
            line.kind() == "INPUT" && line.level() == "DEBUG"
        })
        .await;

    hub.quiet(&channel).await;
    hub.off().await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let ended = fixture.detail_text();
    hub.frames.lock().unwrap().clear();
    hub.line(&channel, recall).await;
    hub.prints(&channel, "<same-shell>").await;
    hub.leave().await;
    assert_eq!(fixture.detail_text(), ended);
    let said = said.await.unwrap();
    assert!(said.contains("SPAWN received"), "nothing on stderr: {said}");
    assert!(!said.contains("\"DEBUG\""), "{said}");
    fixture.remove();
}

/// An agent that ends writes what it still had to: the counts under way too.
#[tokio::test]
async fn an_agent_that_ends_writes_its_last_lines() {
    let fixture = StopFixture::new("detail-last-lines");
    let agent = fixture
        .agent("--stdio")
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .expect("spawn the agent on stdio");
    let mut hub = Hub::over(agent);
    hub.wish("debug", 60_000).await;
    let channel = hub.terminal().await;
    hub.quiet(&channel).await;
    let received = hub.output(&channel);
    assert!(received.0 > 0);
    hub.leave().await;
    let lines = fixture.detail();
    assert!(lines
        .iter()
        .any(|line| line.message() == "terminal shutdown complete"));
    let counted = counted_output(&lines, &channel);
    assert!(counted >= received, "{counted:?} of {received:?}");
    fixture.remove();
}

/// A command that prints about once a second until its terminal ends.
fn print_all_along() -> &'static str {
    if cfg!(windows) {
        "ping -t 127.0.0.1"
    } else {
        "while :; do echo again; sleep 1; done"
    }
}

#[tokio::test]
async fn log_detail_ends_without_its_hub() {
    let fixture = StopFixture::new("detail-ends");
    let daemon = fixture.daemon_with(&[], None);
    let mut asking = Hub::on_daemon(&fixture, "hub-a").await;
    let mut other = Hub::on_daemon(&fixture, "hub-b").await;
    asking.wish("debug", 6_000).await;
    asking.leave().await;

    let during = other.terminal().await;
    other.line(&during, print_all_along()).await;
    let started = fixture
        .detail_with("the start", |line| {
            line.message() == "detailed logging started"
        })
        .await;
    fixture
        .detail_with("the other hub's terminal", |line| {
            line.message() == "terminal started" && line.is_about(&during)
        })
        .await;
    let counted = fixture
        .detail_with("its output, at the end", |line| {
            line.is_count("OUTPUT", &during)
        })
        .await;
    assert!((5_900..=6_100).contains(&elapsed(&started, &counted)));

    let after = other.terminal().await;
    other.line(&after, print_all_along()).await;
    tokio::time::sleep(Duration::from_secs(2)).await;
    let seen = [&during, &after].map(|channel| other.output(channel).0);
    tokio::time::sleep(Duration::from_secs(3)).await;
    for (channel, seen) in [&during, &after].into_iter().zip(seen) {
        assert!(other.output(channel).0 > seen, "it no longer prints");
    }
    let lines = fixture.detail();
    assert!(!lines.iter().any(|line| line.is_about(&after)));
    for line in &lines {
        assert!(elapsed(&started, line) <= 6_100, "after the end: {line:?}");
    }
    fixture.end(daemon).await;
}

#[tokio::test]
async fn a_repeated_request_carries_on() {
    let fixture = StopFixture::new("detail-renewed");
    let daemon = fixture.daemon_with(&[], None);
    let mut hub = Hub::on_daemon(&fixture, "hub-a").await;
    hub.wish("debug", 3_000).await;
    tokio::time::sleep(Duration::from_millis(2_000)).await;
    hub.wish("debug", 3_000).await;
    tokio::time::sleep(Duration::from_millis(1_800)).await;
    let past_the_first = hub.terminal().await;
    tokio::time::sleep(Duration::from_millis(2_500)).await;
    let past_the_second = hub.terminal().await;
    tokio::time::sleep(Duration::from_millis(500)).await;

    let lines = fixture.detail();
    let started = |channel: &str| {
        lines
            .iter()
            .any(|line| line.message() == "terminal started" && line.is_about(channel))
    };
    assert!(started(&past_the_first), "{}", fixture.detail_text());
    assert!(!started(&past_the_second), "{}", fixture.detail_text());
    // One recording, not two.
    let starts = lines
        .iter()
        .filter(|line| line.message() == "detailed logging started");
    assert_eq!(starts.count(), 1);
    fixture.end(daemon).await;
}

/// The case of a replaced connection is beside the daemon's STOP one
/// (`daemon.rs`).
#[tokio::test]
async fn the_most_detailed_wish_of_two_hubs_wins() {
    let fixture = StopFixture::new("detail-two-hubs");
    let daemon = fixture.daemon_with(&[], None);
    let mut a = Hub::on_daemon(&fixture, "hub-a").await;
    let mut b = Hub::on_daemon(&fixture, "hub-b").await;
    let received = |lines: &[DetailLine]| {
        let wishes = lines.iter().filter(|line| line.kind() == "LOG_DETAIL");
        wishes.filter(|line| line.level() == "DEBUG").count()
    };
    let taken = |lines: &[DetailLine]| {
        let traces = lines.iter().filter(|line| line.level() == "TRACE");
        traces
            .filter(|line| line.message() == "detailed logging request taken")
            .count()
    };
    let written = || async {
        tokio::time::sleep(Duration::from_millis(500)).await;
        fixture.detail()
    };

    b.wish("debug", 60_000).await;
    let lines = written().await;
    assert_eq!((received(&lines), taken(&lines)), (1, 0));
    // Each of them leaves its own TRACE.
    a.wish("trace", 60_000).await;
    let lines = written().await;
    assert_eq!((received(&lines), taken(&lines)), (2, 1));
    b.wish("debug", 60_000).await;
    let lines = written().await;
    assert_eq!((received(&lines), taken(&lines)), (3, 2));
    b.wish("debug", 60_000).await;
    let lines = written().await;
    assert_eq!((received(&lines), taken(&lines)), (4, 3));

    let channel = b.terminal().await;
    b.quiet(&channel).await;
    let before = b.output(&channel);
    assert!(before.0 > 0);
    a.off().await;
    // A's own off is judged by B's wish.
    let lines = written().await;
    assert_eq!((received(&lines), taken(&lines)), (5, 3));
    b.wish("debug", 60_000).await;
    let lines = written().await;
    assert_eq!((received(&lines), taken(&lines)), (6, 3));
    // The count under way is not written by A's off, but at its 10 seconds.
    assert_eq!(counted_output(&lines, &channel), (0, 0));
    let count = fixture
        .detail_with("the count", |line| line.is_count("OUTPUT", &channel))
        .await;
    assert!((10_000..11_500).contains(&count.number("over_ms")));

    // A trace wish that ends by itself leaves the debug one.
    a.wish("trace", 1_000).await;
    tokio::time::sleep(Duration::from_millis(1_500)).await;
    b.wish("debug", 60_000).await;
    let lines = written().await;
    assert_eq!((received(&lines), taken(&lines)), (8, 4));

    let before = written().await.len();
    b.off().await;
    // The last off leaves the counts under way, and no line of its own.
    let lines = written().await;
    for line in &lines[before..] {
        assert!(line.message().starts_with("messages "), "{line:?}");
    }
    let ended = lines.len();
    b.line(&channel, remember_and_recall().1).await;
    a.settled().await;
    b.quiet(&channel).await;
    assert_eq!(fixture.detail().len(), ended);
    fixture.end(daemon).await;
}

#[tokio::test]
async fn a_terminal_outlives_a_detail_that_cannot_be_written() {
    const LOST: &str = "detailed logging is losing lines";
    // First a detail that cannot be written, then a write that does not
    // return: another program holds what the agent waits for.
    for stuck in [false, true] {
        let fixture = StopFixture::new("detail-unwritable");
        std::fs::create_dir_all(fixture.logs()).unwrap();
        let lock = fixture.logs().join("agent-detail.lock");
        let held = if stuck {
            let file = std::fs::File::create(&lock).unwrap();
            file.lock().unwrap();
            Some(file)
        } else {
            std::fs::create_dir(&lock).unwrap();
            None
        };
        let daemon = fixture.daemon_with(&["--log-level", "error"], None);
        let mut hub = Hub::on_daemon(&fixture, "hub-a").await;
        hub.wish("debug", 60_000).await;
        let (remember, recall) = remember_and_recall();
        let channel = hub.terminal().await;
        hub.line(&channel, remember).await;
        hub.line(&channel, recall).await;
        hub.prints(&channel, "<same-shell>").await;

        let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
        while !fixture.usual().contains(LOST) {
            assert!(tokio::time::Instant::now() < deadline, "stuck: {stuck}");
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        hub.frames.lock().unwrap().clear();
        hub.line(&channel, recall).await;
        hub.prints(&channel, "<same-shell>").await;
        tokio::time::sleep(Duration::from_secs(2)).await;
        let usual = fixture.usual();
        assert_eq!(usual.matches(LOST).count(), 1, "{usual}");
        assert!(usual.contains("\"ERROR\""), "{usual}");
        assert!(fixture.files("agent-detail.").is_empty());
        drop(held);
        fixture.end(daemon).await;
    }
}

/// Make `channel` print the 5 MB of `file`, and return once it has.
async fn print_file(hub: &mut Hub, channel: &str, file: &std::path::Path, marker: &str) {
    ask_to_print(hub, channel, file, marker).await;
    file_printed(hub, channel, marker).await;
}

/// Ask `channel` to print `file`, then `<marker>`.
async fn ask_to_print(hub: &mut Hub, channel: &str, file: &std::path::Path, marker: &str) {
    let (print, end) = if cfg!(windows) {
        ("type", format!("echo ^<{marker}^>"))
    } else {
        ("cat", format!("echo \"<{marker}\"\">\""))
    };
    let separator = if cfg!(windows) { "&" } else { ";" };
    hub.line(
        channel,
        &format!("{print} \"{}\" {separator} {end}", file.display()),
    )
    .await;
}

/// Wait for the marker [`ask_to_print`] has the shell print after the file, then
/// until the terminal is quiet.
async fn file_printed(hub: &mut Hub, channel: &str, marker: &str) {
    hub.prints(channel, &format!("<{marker}>")).await;
    hub.quiet(channel).await;
}

#[tokio::test]
async fn output_is_counted_not_listed() {
    let fixture = StopFixture::new("detail-output");
    let daemon = fixture.daemon_with(&[], None);
    let mut hub = Hub::on_daemon(&fixture, "hub-a").await;
    let file = fixture.dir.join("five-megabytes.txt");
    std::fs::write(&file, format!("{}\r\n", "x".repeat(78)).repeat(62_500)).unwrap();
    // Longer than the two prints may take.
    hub.wish("debug", 600_000).await;
    let channel = hub.terminal().await;
    let begun = tokio::time::Instant::now();
    print_file(&mut hub, &channel, &file, "first").await;
    for _ in 0..3 {
        hub.send(vec![
            ("type", sv("SNAPSHOT_REQ")),
            ("channel_id", sv(&channel)),
        ])
        .await;
    }
    // The agent says a terminal's output is held back once in 10 seconds: past
    // that since the first print, the next time has a line of its own.
    let again = tokio::time::Instant::now() + Duration::from_secs(10);
    tokio::time::sleep_until(again.max(begun + Duration::from_secs(15))).await;
    let held_back_lines = || {
        let lines = fixture.detail();
        let held = lines
            .iter()
            .filter(|l| l.message().starts_with("output held back"));
        held.count()
    };
    let before = held_back_lines();
    // Not read for a while, and until the agent has held output back: a busy
    // machine can take longer than that to start printing.
    hub.reading.send_replace(false);
    ask_to_print(&mut hub, &channel, &file, "second").await;
    tokio::time::sleep(Duration::from_secs(2)).await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    while held_back_lines() == before {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the agent did not hold the second print back; the detail holds\n{}",
            fixture.detail_text()
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    hub.reading.send_replace(true);
    file_printed(&mut hub, &channel, "second").await;
    assert!(
        counted_output(&fixture.detail(), &channel).0 > 0,
        "no line before the terminal ends"
    );

    hub.line(&channel, "exit").await;
    hub.until("CHANNEL_EXIT", |frame| {
        frame["type"].as_str() == Some("CHANNEL_EXIT")
    })
    .await;
    // Written when the terminal ends, not once their 10 seconds are over.
    let received = hub.output(&channel);
    assert!(received.1 > 5_000_000, "it printed {received:?}");
    let exit = fixture
        .detail_with("the exit", |line| line.kind() == "CHANNEL_EXIT")
        .await;
    output_counted(&fixture, &channel, received).await;

    let lines = fixture.detail();
    let counts: Vec<&DetailLine> = lines
        .iter()
        .filter(|line| line.is_count("OUTPUT", &channel))
        .collect();
    let last = counts.len() - 1;
    for pair in counts[..last].windows(2) {
        assert!(about_ten_seconds_apart(pair[0], pair[1]), "{pair:?}");
    }
    for count in &counts[..last] {
        assert!(count.number("over_ms") >= 10_000, "{count:?}");
    }
    assert!(elapsed(&exit, counts[last]) < 1_000);
    assert!(lines
        .iter()
        .all(|line| line.kind() != "OUTPUT" || line.message() == "messages sent"));
    let snapshots = |kind: &str| -> u64 {
        let counts = lines.iter().filter(|line| line.is_count(kind, &channel));
        counts.map(|line| line.number("count")).sum()
    };
    for kind in ["SNAPSHOT_REQ", "SNAPSHOT_RES"] {
        assert_eq!(snapshots(kind), 3);
        // Together, but for a count that ended between two of them.
        let of_kind = lines.iter().filter(|line| line.kind() == kind);
        assert!((1..=2).contains(&of_kind.count()), "{kind}");
    }
    let held_back: Vec<&DetailLine> = lines
        .iter()
        .filter(|line| line.message().starts_with("output held back"))
        .collect();
    assert!(!held_back.is_empty());
    for pair in held_back.windows(2) {
        assert!(about_ten_seconds_apart(pair[0], pair[1]), "{pair:?}");
    }
    fixture.end(daemon).await;
}

/// An open count is written when recording is turned off and when the
/// connection closes; what is printed while the hub is away counts once, on its
/// next connection.
#[tokio::test]
async fn an_open_output_count_is_written_at_every_end() {
    let fixture = StopFixture::new("detail-open-counts");
    let daemon = fixture.daemon_with(&[], None);
    let mut hub = Hub::on_daemon(&fixture, "hub-a").await;
    let channel = hub.terminal().await;
    hub.quiet(&channel).await;
    let recall = remember_and_recall().1;

    let unrecorded = hub.output(&channel);
    hub.wish("debug", 60_000).await;
    hub.line(&channel, recall).await;
    hub.quiet(&channel).await;
    let all = hub.output(&channel);
    let first = (all.0 - unrecorded.0, all.1 - unrecorded.1);
    assert!(first.0 > 0);
    hub.off().await;
    let asked = tokio::time::Instant::now();
    output_counted(&fixture, &channel, first).await;
    assert!(asked.elapsed() < Duration::from_secs(5), "not at the off");

    // Not recorded, so not in what comes after either.
    hub.line(&channel, recall).await;
    hub.quiet(&channel).await;
    let unrecorded = hub.output(&channel);
    hub.wish("debug", 60_000).await;
    let away = if cfg!(windows) {
        "ping -n 4 127.0.0.1 >nul & echo ^<away^>"
    } else {
        "sleep 3; echo \"<away\"\">\""
    };
    hub.line(&channel, away).await;
    tokio::time::sleep(Duration::from_millis(1_000)).await;
    let all = hub.output(&channel);
    let second = (
        first.0 + all.0 - unrecorded.0,
        first.1 + all.1 - unrecorded.1,
    );
    assert!(second.0 > first.0);
    hub.leave().await;
    output_counted(&fixture, &channel, second).await;
    // As it closes, not once their 10 seconds are over.
    let lines = fixture.detail();
    let closed = lines
        .iter()
        .find(|line| line.message() == "connection closed")
        .unwrap();
    let last = lines
        .iter()
        .rfind(|line| line.is_count("OUTPUT", &channel))
        .unwrap();
    assert!(elapsed(closed, last) < 1_000, "{closed:?} {last:?}");

    // Kept meanwhile, and not counted yet.
    tokio::time::sleep(Duration::from_secs(4)).await;
    assert_eq!(counted_output(&fixture.detail(), &channel), second);
    let mut hub = Hub::on_daemon(&fixture, "hub-a").await;
    hub.prints(&channel, "<away>").await;
    hub.quiet(&channel).await;
    let handed = hub.output(&channel);
    hub.off().await;
    output_counted(
        &fixture,
        &channel,
        (second.0 + handed.0, second.1 + handed.1),
    )
    .await;
    // Each count is of the connection it was given to.
    let lines = fixture.detail();
    let mut connections: Vec<u64> = lines
        .iter()
        .filter(|line| line.is_count("OUTPUT", &channel))
        .map(|line| line.number("connection"))
        .collect();
    connections.dedup();
    let next = lines
        .iter()
        .rfind(|line| line.kind() == "AUTH")
        .unwrap()
        .number("connection");
    assert_eq!(connections, [closed.number("connection"), next]);
    fixture.end(daemon).await;
}

#[tokio::test]
async fn typing_leaves_one_line() {
    let fixture = StopFixture::new("detail-typing");
    let daemon = fixture.daemon_with(&[], Some("trace"));
    let mut hub = Hub::on_daemon(&fixture, "hub-a").await;
    let typed = hub.terminal().await;
    hub.quiet(&typed).await;
    hub.wish("trace", 120_000).await;
    for _ in 0..20 {
        hub.input(&typed, b"k").await;
    }
    hub.off().await;
    hub.wish("trace", 120_000).await;
    hub.input(&typed, b"k").await;
    hub.settled().await;

    // A paste cancelled midway.
    let pasted = hub.terminal().await;
    for seq in 0..4 {
        hub.send(vec![
            ("type", sv("PASTE")),
            ("channel_id", sv(&pasted)),
            ("paste_id", iv(7_654_321)),
            ("seq", iv(seq)),
            ("data", rmpv::Value::Binary(vec![b'p'; 50_000])),
            ("last", rmpv::Value::Boolean(false)),
        ])
        .await;
    }
    hub.until("PASTE_ACK", |frame| {
        frame["type"].as_str() == Some("PASTE_ACK")
    })
    .await;
    hub.send(vec![
        ("type", sv("PASTE_CANCEL")),
        ("channel_id", sv(&pasted)),
        ("paste_id", iv(7_654_321)),
    ])
    .await;
    hub.until("PASTE_CLOSED", |frame| {
        frame["type"].as_str() == Some("PASTE_CLOSED")
    })
    .await;

    // A terminal that takes no input: on Unix a program that does not read; on
    // Windows, one whose output the hub does not read (`daemon_input_tests.rs`).
    let stuck = hub.terminal().await;
    if cfg!(windows) {
        let file = fixture.dir.join("much.txt");
        std::fs::write(&file, format!("{}\r\n", "x".repeat(78)).repeat(250_000)).unwrap();
        hub.quiet(&stuck).await;
        hub.reading.send_replace(false);
        hub.line(&stuck, &format!("type \"{}\"", file.display()))
            .await;
        tokio::time::sleep(Duration::from_secs(3)).await;
    } else {
        hub.line(&stuck, "exec sleep 600").await;
        hub.quiet(&stuck).await;
    }
    let refused = "terminal takes no input";
    let block = vec![b'z'; 32 * 1024];
    let mut sent = 0;
    while !fixture.usual().contains(refused) {
        assert!(sent < 1_000, "the terminal takes everything");
        hub.input(&stuck, &block).await;
        sent += 1;
    }
    // Told by the first ones refused, before the many that follow.
    fixture
        .detail_with("a refusal", |line| {
            line.is_about(&stuck) && line.kind() == "ERROR"
        })
        .await;
    let first_ones = fixture.detail().len();
    for _ in 0..200 {
        hub.input(&stuck, b"k").await;
    }
    hub.reading.send_replace(true);
    hub.settled().await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    // Whatever their words: nowhere near a line each.
    let more = fixture.detail().len() - first_ones;
    assert!(more < 50, "{more} lines for 200 keys");
    // Then the terminal is gone: the same kind of line, for another reason.
    hub.send(vec![("type", sv("DESTROY")), ("channel_id", sv(&stuck))])
        .await;
    hub.until("the terminal's end", |frame| {
        frame["type"].as_str() == Some("CHANNEL_EXIT")
            && frame["channel_id"].as_str() == Some(&stuck)
    })
    .await;
    hub.input(&stuck, b"k").await;
    hub.until("a refusal for want of a terminal", |frame| {
        frame["code"].as_str() == Some("CHANNEL_NOT_FOUND")
    })
    .await;
    hub.settled().await;
    tokio::time::sleep(Duration::from_millis(500)).await;

    let lines = fixture.detail();
    let about = |channel: &str, kind: &str| -> Vec<&DetailLine> {
        lines
            .iter()
            .filter(|line| line.is_about(channel) && line.kind() == kind)
            .collect()
    };
    let spaced = |channel: &str, kind: &str, codes: &[&str]| {
        let found = about(channel, kind);
        assert!(!found.is_empty(), "no {kind} line");
        for pair in found.windows(2) {
            assert!(about_ten_seconds_apart(pair[0], pair[1]), "{pair:?}");
        }
        for line in found {
            // Nothing but which terminal and which type.
            let known = ["message received", "message sent", "input refused"];
            assert!(known.contains(&line.message()), "{line:?}");
            let mut expected = serde_json::json!({
                "message": line.message(), "channel_id": channel, "type": kind,
            });
            if !codes.is_empty() {
                let code = line.0["fields"]["code"].as_str().expect("a code");
                assert!(codes.contains(&code), "{line:?}");
                expected["code"] = code.into();
            }
            assert_eq!(line.0["fields"], expected);
        }
    };
    assert_eq!(about(&typed, "INPUT").len(), 1);
    spaced(&typed, "INPUT", &[]);
    for kind in ["PASTE", "PASTE_ACK", "PASTE_CANCEL", "PASTE_CLOSED"] {
        spaced(&pasted, kind, &[]);
    }
    spaced(&stuck, "INPUT", &[]);
    spaced(&stuck, "ERROR", &["INPUT_DROPPED", "CHANNEL_NOT_FOUND"]);
    assert_eq!(
        about(&stuck, "ERROR")[0].0["fields"]["code"],
        "INPUT_DROPPED"
    );

    let usual = fixture.usual();
    assert_eq!(usual.matches(refused).count(), 1);
    for word in ["INPUT", "PASTE", "7654321", "50000"] {
        assert!(!usual.contains(word), "{word} in the usual log");
    }
    // The usual log is at TRACE, and says so of other messages.
    assert!(usual.contains("RESIZE") || usual.contains("HEARTBEAT"));
    fixture.end(daemon).await;
}

#[tokio::test]
async fn file_requests_leave_their_steps_and_no_name() {
    let fixture = StopFixture::new("detail-files");
    let folder = fixture.dir.join("qzlistedqz");
    std::fs::create_dir(&folder).unwrap();
    std::fs::write(folder.join("qzfileqz"), "").unwrap();
    let daemon = fixture.daemon_with(&[], None);
    let mut hub = Hub::on_daemon(&fixture, "hub-a").await;
    hub.wish("trace", 60_000).await;
    for (id, path) in [("one", folder.to_str().unwrap()), ("two", "/")] {
        hub.send(vec![
            ("type", sv("FILES_LIST")),
            ("request_id", sv(id)),
            ("path", sv(path)),
        ])
        .await;
        hub.until("the last entries", |frame| {
            frame["type"].as_str() == Some("FILES_ENTRIES")
                && frame["request_id"].as_str() == Some(id)
                && frame["done"].as_bool() == Some(true)
        })
        .await;
    }
    let mut steps = vec!["file request answered"];
    if cfg!(windows) {
        steps.extend(["reading descriptors", "probing a drive root"]);
    }
    for step in steps {
        fixture
            .detail_with(step, |line| line.message() == step)
            .await;
    }
    let text = fixture.detail_text();
    for name in ["qzlistedqz", "qzfileqz"] {
        assert!(!holds(&text, name), "{name} in the detail:\n{text}");
    }
    fixture.end(daemon).await;
}

#[tokio::test]
async fn an_invalid_log_detail_changes_nothing() {
    let fixture = StopFixture::new("detail-invalid");
    let daemon = fixture.daemon_with(&[], None);
    let mut hub = Hub::on_daemon(&fixture, "hub-a").await;
    hub.wish("trace", 60_000).await;
    let invalid = [
        vec![],
        vec![("level", sv("verbose")), ("remaining_ms", iv(1_000))],
        vec![("level", sv("debug"))],
        vec![("level", sv("debug")), ("remaining_ms", rmpv::Value::Nil)],
        vec![("level", sv("debug")), ("remaining_ms", iv(0))],
        vec![("level", sv("debug")), ("remaining_ms", iv(-1))],
        vec![("level", sv("debug")), ("remaining_ms", iv(86_400_001))],
        vec![
            ("level", sv("debug")),
            ("remaining_ms", rmpv::Value::F64(1.5)),
        ],
        vec![("level", sv("off")), ("remaining_ms", iv(1_000))],
        vec![("level", sv("off")), ("extra", iv(1))],
        vec![("level", sv("trace")), ("level", sv("off"))],
        vec![
            ("level", sv("debug")),
            ("remaining_ms", iv(1_000)),
            ("remaining_ms", iv(2_000)),
        ],
        vec![
            ("level", sv("debug")),
            ("remaining_ms", iv(1_000)),
            ("extra", iv(1)),
        ],
    ];
    for (index, fields) in invalid.into_iter().enumerate() {
        hub.frames.lock().unwrap().clear();
        let shown = format!("{fields:?}");
        let mut message = vec![("type", sv("LOG_DETAIL"))];
        message.extend(fields);
        hub.send(message).await;
        hub.settled().await;
        let refused = hub.frames.lock().unwrap().iter().any(|frame| {
            frame["type"].as_str() == Some("ERROR")
                && frame["code"].as_str() == Some("INVALID_MESSAGE")
        });
        assert!(refused, "taken: {shown}");
        // Still recording, and at trace: the wish in force is the first one.
        let channel = hub.terminal().await;
        fixture
            .detail_with(&shown, |line| {
                line.message() == "terminal started" && line.is_about(&channel)
            })
            .await;
        let taken = |lines: Vec<DetailLine>| {
            let traces = lines.into_iter().filter(|line| line.level() == "TRACE");
            traces.count()
        };
        assert_eq!(taken(fixture.detail()), 1 + index, "{shown}");
        let mut other = Hub::on_daemon(&fixture, "hub-b").await;
        other.wish("debug", 86_400_000).await;
        other.leave().await;
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(taken(fixture.detail()), 2 + index, "{shown}");
    }

    // Nor does a refused one move the end of the wish in force.
    hub.wish("trace", 2_000).await;
    tokio::time::sleep(Duration::from_millis(1_500)).await;
    hub.send(vec![
        ("type", sv("LOG_DETAIL")),
        ("level", sv("trace")),
        ("remaining_ms", iv(60_000)),
        ("extra", iv(1)),
    ])
    .await;
    hub.settled().await;
    // The other hub's debug one ends too.
    let mut other = Hub::on_daemon(&fixture, "hub-b").await;
    other.off().await;
    tokio::time::sleep(Duration::from_millis(1_000)).await;
    let ended = fixture.detail().len();
    hub.terminal().await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(fixture.detail().len(), ended, "{}", fixture.detail_text());
    fixture.end(daemon).await;
}

/// Only what answers a key, or a RESIZE, is told once in a while: an ERROR
/// about another request has its line, whatever came before it.
#[tokio::test]
async fn a_refused_resize_hides_no_other_error() {
    let fixture = StopFixture::new("detail-errors");
    let daemon = fixture.daemon_with(&[], None);
    let mut hub = Hub::on_daemon(&fixture, "hub-a").await;
    hub.wish("debug", 60_000).await;
    let gone = new_id();
    for _ in 0..5 {
        hub.send(vec![
            ("type", sv("RESIZE")),
            ("channel_id", sv(&gone)),
            ("cols", iv(80)),
            ("rows", iv(24)),
        ])
        .await;
        hub.input(&gone, b"k").await;
    }
    for _ in 0..2 {
        hub.send(vec![("type", sv("CWD_QUERY")), ("channel_id", sv(&gone))])
            .await;
    }
    hub.settled().await;
    let answered = hub.types().iter().filter(|kind| *kind == "ERROR").count();
    assert_eq!(answered, 12);
    hub.off().await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    // One for the sizes, one for the keys, and each of the two others.
    let lines = fixture.detail();
    let errors = lines
        .iter()
        .filter(|line| line.kind() == "ERROR" && line.is_about(&gone));
    assert_eq!(errors.count(), 4, "{}", fixture.detail_text());
    fixture.end(daemon).await;
}

/// The usual log keeps its own level, and the detail does not follow it.
#[tokio::test]
async fn the_detail_and_the_usual_log_each_have_a_level() {
    for level in ["warn", "error", "debug"] {
        let fixture = StopFixture::new("detail-level");
        let daemon = fixture.daemon_with(&["--log-level", level], None);
        let mut hub = Hub::on_daemon(&fixture, "hub-a").await;
        // Before the detail is asked for, and while it is written.
        let usual_as_started = || {
            let usual = fixture.usual();
            let debug = usual.contains("\"DEBUG\"");
            assert_eq!(debug, level == "debug", "at {level}: {usual}");
        };
        hub.terminal().await;
        usual_as_started();
        hub.wish("debug", 60_000).await;
        hub.terminal().await;
        let line = fixture
            .detail_with("the SPAWN", |line| line.kind() == "SPAWN")
            .await;
        assert_eq!(line.level(), "DEBUG");
        usual_as_started();
        fixture.end(daemon).await;
    }
}

/// Whether a log holds `marker` in any form that lets it through: itself, or the
/// bytes a message carries, as numbers one after the other, with or without
/// their places before them.
fn holds(log: &str, marker: &str) -> bool {
    let numbers = |skip: &str| -> String {
        let mut kept = String::from(",");
        for item in log.split([',', '[', ']', '{', '}', '\n']) {
            let item = match (skip, item.rsplit_once(':')) {
                ("places", Some((_, value))) => value,
                _ => item,
            };
            if !item.trim().is_empty() {
                kept.push_str(item.trim());
                kept.push(',');
            }
        }
        kept
    };
    let bytes: String = marker.bytes().map(|byte| format!(",{byte}")).collect();
    let bytes = bytes + ",";
    log.contains(marker)
        || ["", "places"]
            .iter()
            .any(|skip| numbers(skip).contains(&bytes))
}

#[test]
fn holds_finds_a_text_in_each_form() {
    for log in [
        r#"{"fields":{"data":"a qz b"}}"#,
        r#"{"fields":{"data":[1,113,122,2]}}"#,
        r#"{"fields":{"message":"Input { data: [1, 113, 122, 2] }"}}"#,
        r#"{"fields":{"data":{"7":1,"8":113,"9":122,"10":2}}}"#,
    ] {
        assert!(holds(log, "qz"), "{log}");
    }
    assert!(!holds(r#"{"fields":{"data":[113,1,122]}}"#, "qz"));
}

/// Copy `cmd.exe` as `program`, with its texts: an administrator's one has a word
/// of them to put in its title, and refuses to set any without it.
fn copy_cmd(program: &std::path::Path) {
    let system = std::path::PathBuf::from(std::env::var_os("SystemRoot").unwrap()).join("System32");
    std::fs::copy(system.join("cmd.exe"), program).unwrap();
    let name = program.file_name().unwrap().to_str().unwrap();
    for language in std::fs::read_dir(&system).unwrap().flatten() {
        let texts = language.path().join("cmd.exe.mui");
        if texts.is_file() {
            let beside = program.with_file_name(language.file_name());
            std::fs::create_dir_all(&beside).unwrap();
            std::fs::copy(&texts, beside.join(format!("{name}.mui"))).unwrap();
        }
    }
}

#[tokio::test]
async fn no_content_in_the_most_detailed_log() {
    const STARTED: &str = "qzstartedqz";
    const TYPED: &str = "qztypedqz";
    const FAILED: &str = "qzfailedqz";
    const PEER: &str = "qzpeerqz";
    const FOLDER: &str = "qzfolderqz";
    const SHELLS: &str = "qzshellsqz";

    let fixture = StopFixture::new("detail-content");
    // A shell the agent offers, from a folder with a marker in its name.
    let offered = fixture.dir.join(SHELLS);
    std::fs::create_dir(&offered).unwrap();
    let mut command = fixture.agent("--daemon");
    let offered_shell = if cfg!(windows) {
        let system = std::env::var("SystemRoot").unwrap();
        let shell = offered.join("powershell.exe");
        std::fs::copy(format!(r"{system}\System32\cmd.exe"), &shell).unwrap();
        let path = std::env::join_paths(
            std::iter::once(offered.clone())
                .chain(std::env::split_paths(&std::env::var_os("PATH").unwrap())),
        );
        command.env("PATH", path.unwrap());
        shell
    } else {
        let shell = offered.join("sh");
        std::fs::copy("/bin/sh", &shell).unwrap();
        command.env("SHELL", &shell);
        shell
    };
    let daemon = DaemonGuard(
        command
            .env("RUST_LOG", "trace")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::inherit())
            .spawn()
            .expect("spawn daemon"),
    );
    let mut watching = Hub::on_daemon(&fixture, "hub-a").await;
    watching.wish("trace", 120_000).await;
    // Its HELLO comes while the first one's wish is in force.
    let mut hub = Hub::on_daemon(&fixture, "hub-b").await;
    let hello = hub.frames.lock().unwrap()[0].to_string();
    assert!(hello.contains(SHELLS), "{hello}");

    let folder = fixture.dir.join(FOLDER);
    std::fs::create_dir(&folder).unwrap();
    let program = folder.join(if cfg!(windows) { "shell.exe" } else { "shell" });
    if cfg!(windows) {
        copy_cmd(&program);
    } else {
        std::fs::copy("/bin/sh", &program).unwrap();
    }
    let directory = fixture.dir.join(STARTED);
    std::fs::create_dir(&directory).unwrap();
    // The title and the notification, as escape sequences a program prints.
    let escapes = fixture.dir.join("escapes.txt");
    std::fs::write(
        &escapes,
        format!("\x1b]2;{STARTED}\x07\x1b]9;{STARTED}\x07{TYPED}\r\n"),
    )
    .unwrap();
    let channel = new_id();
    let arguments = if cfg!(windows) {
        vec![sv("/K"), sv("rem"), sv(STARTED)]
    } else {
        vec![sv("-i"), sv("-s"), sv(STARTED)]
    };
    hub.spawn(
        &channel,
        program.to_str().unwrap(),
        vec![
            ("args", rmpv::Value::Array(arguments)),
            ("cwd", sv(directory.to_str().unwrap())),
            ("env", msgmap(vec![(STARTED, sv(STARTED))])),
        ],
    )
    .await;
    hub.until("SPAWN_OK", |frame| {
        frame["type"].as_str() == Some("SPAWN_OK")
    })
    .await;
    let carries = |frame: &rmpv::Value, kind: &str, marker: &str| {
        frame["type"].as_str() == Some(kind) && frame.to_string().contains(marker)
    };
    if cfg!(windows) {
        // `cmd` keeps no title a program printed once that program is over.
        hub.quiet(&channel).await;
        hub.line(&channel, &format!("title {STARTED}")).await;
        hub.until("the title", |frame| carries(frame, "TITLE_CHANGE", STARTED))
            .await;
    }
    let print = if cfg!(windows) { "type" } else { "cat" };
    hub.line(&channel, &format!("{print} \"{}\"", escapes.display()))
        .await;
    hub.until("the title", |frame| carries(frame, "TITLE_CHANGE", STARTED))
        .await;
    hub.until("the notification", |frame| {
        carries(frame, "NOTIFICATION", STARTED)
    })
    .await;
    hub.input(&channel, TYPED.as_bytes()).await;
    hub.send(vec![
        ("type", sv("PASTE")),
        ("channel_id", sv(&channel)),
        ("paste_id", iv(1)),
        ("seq", iv(0)),
        ("data", rmpv::Value::Binary(TYPED.as_bytes().to_vec())),
        ("last", rmpv::Value::Boolean(true)),
    ])
    .await;
    hub.prints(&channel, TYPED).await;
    hub.until("PASTE_ACK", |frame| {
        frame["type"].as_str() == Some("PASTE_ACK")
    })
    .await;

    // An elevation secret, and a start that fails.
    hub.spawn(
        &new_id(),
        test_shell().0,
        vec![
            ("elevated", rmpv::Value::Boolean(true)),
            ("elevation_method", sv("custom")),
            ("elevation_secret", sv(STARTED)),
            (
                "custom_command",
                sv(&format!("no-such-command --password {STARTED}")),
            ),
        ],
    )
    .await;
    hub.until("SPAWN_ERR", |frame| {
        frame["type"].as_str() == Some("SPAWN_ERR")
    })
    .await;
    hub.spawn(
        &new_id(),
        test_shell().0,
        vec![(
            "cwd",
            sv(fixture.dir.join(FAILED).join("gone").to_str().unwrap()),
        )],
    )
    .await;
    // Each failed start says so in a LOG, which comes after its SPAWN_ERR.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    while hub.types().iter().filter(|kind| *kind == "LOG").count() < 2 {
        assert!(tokio::time::Instant::now() < deadline, "{:?}", hub.types());
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    // Free text both ways: the agent's ERROR quotes the id it was given.
    hub.send(vec![
        ("type", sv("ERROR")),
        ("code", sv(PEER)),
        ("message", sv(PEER)),
        ("channel_id", sv(PEER)),
    ])
    .await;
    hub.input(PEER, b"k").await;
    hub.until("an ERROR about it", |frame| {
        carries(frame, "ERROR", PEER) && frame["message"].as_str().unwrap().contains(PEER)
    })
    .await;
    hub.off().await;
    watching.off().await;
    tokio::time::sleep(Duration::from_millis(500)).await;

    // A line for each of these messages, so that an absent one proves nothing.
    let lines = fixture.detail();
    let has = |message: &str, kind: &str| {
        lines
            .iter()
            .any(|line| line.message() == message && line.kind() == kind)
    };
    for (message, kinds) in [
        (
            "message received",
            &["AUTH", "SPAWN", "INPUT", "PASTE", "ERROR"][..],
        ),
        (
            "message sent",
            &[
                "HELLO",
                "SPAWN_OK",
                "SPAWN_ERR",
                "PASTE_ACK",
                "ERROR",
                "LOG",
            ][..],
        ),
        (
            "messages sent",
            &["OUTPUT", "TITLE_CHANGE", "NOTIFICATION"][..],
        ),
    ] {
        for kind in kinds {
            assert!(has(message, kind), "no {kind}: {}", fixture.detail_text());
        }
    }
    let shells = &lines.iter().find(|line| line.kind() == "HELLO").unwrap().0["fields"]["shells"];
    let shell = offered_shell.file_name().unwrap().to_str().unwrap();
    assert!(
        shells.as_array().unwrap().contains(&shell.into()),
        "{shells}"
    );
    let failed = lines
        .iter()
        .filter(|line| line.message() == "terminal not started");
    let codes: Vec<&serde_json::Value> = failed.map(|line| &line.0["fields"]["code"]).collect();
    assert_eq!(codes.len(), 2, "{codes:?}");
    for kind in ["SPAWN", "SPAWN_ERR"] {
        let of_kind = lines.iter().filter(|line| line.kind() == kind);
        let expected = if kind == "SPAWN" { 3 } else { 2 };
        assert_eq!(of_kind.count(), expected, "{kind}");
    }

    let logs = lines.iter().filter(|line| line.kind() == "LOG");
    let sent = hub.types().iter().filter(|kind| *kind == "LOG").count();
    assert_eq!(logs.count(), sent);

    let detail = fixture.detail_text();
    for marker in [STARTED, TYPED, FAILED, PEER, FOLDER, SHELLS] {
        assert!(!holds(&detail, marker), "{marker} in the detail");
    }
    let usual = fixture.usual();
    assert!(usual.contains("SPAWN_OK"), "{usual}");
    let failed: Vec<serde_json::Value> = usual
        .lines()
        .filter(|line| line.contains("SPAWN_ERR"))
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    let [failed, elsewhere] = &failed[..] else {
        panic!("the usual log says that two starts failed: {failed:?}");
    };
    let fields = elsewhere["fields"].as_object().unwrap();
    let names: Vec<&String> = fields.keys().collect();
    assert_eq!(names, ["code", "message", "program"]);
    // Its code, without the system's text.
    assert_eq!(
        failed["fields"],
        serde_json::json!({
            "message": "SPAWN_ERR — PTY creation failed",
            "program": "custom elevation command",
            "code": "SHELL_NOT_FOUND",
        })
    );
    for marker in [FAILED, FOLDER] {
        assert!(!holds(&usual, marker), "{marker} in the usual log");
    }
    hub.leave().await;
    fixture.end(daemon).await;
}

// ---------------------------------------------------------------------------
// --export-logs: the agent's log files, for a hub that downloads them (#1339)
// ---------------------------------------------------------------------------

/// What `--export-logs` wrote, read as PROTOCOL.md describes it.
#[derive(Debug, Default, PartialEq)]
struct Export {
    files: Vec<(String, Vec<u8>)>,
    ended: bool,
    failed: bool,
}

impl Export {
    fn read(output: &[u8]) -> Self {
        let mut rest = output
            .strip_prefix(b"\0lasterm-export-logs 1\n")
            .expect("the start mark, first");
        let mut export = Self::default();
        while !rest.is_empty() {
            assert!(
                !export.ended && !export.failed,
                "nothing after the last record"
            );
            let at = rest.iter().position(|&byte| byte == b'\n').expect("a line");
            let line = std::str::from_utf8(&rest[..at]).expect("an ASCII record");
            rest = &rest[at + 1..];
            match line.split_once(' ') {
                Some(("file", name)) => export.files.push((name.to_owned(), Vec::new())),
                Some(("data", length)) => {
                    let (data, after) = rest.split_at(length.parse().expect("a length"));
                    export.files.last_mut().expect("a file").1.extend(data);
                    rest = after;
                }
                None if line == "end" => export.ended = true,
                None if line == "failed" => export.failed = true,
                _ => panic!("no such record: {line}"),
            }
        }
        export
    }

    fn names(&self) -> Vec<&str> {
        self.files.iter().map(|(name, _)| name.as_str()).collect()
    }
}

const DAILY: &str = "agent-daemon.2026-12-20.jsonl";
const DETAIL: &str = "agent-detail.20261220T101112131Z.42.1.jsonl";

impl StopFixture {
    /// The logs folder, created, with `files` in it.
    fn log_files(&self, files: &[(&str, &[u8])]) -> std::path::PathBuf {
        let logs = self.logs();
        std::fs::create_dir_all(&logs).expect("create the logs folder");
        for (name, bytes) in files {
            std::fs::write(logs.join(name), bytes).expect("write a log file");
        }
        logs
    }

    fn export(&self) -> Command {
        let mut command = Command::new(env!("CARGO_BIN_EXE_lasterm-agent"));
        command
            .arg("--export-logs")
            .env("XDG_STATE_HOME", &self.dir)
            .env("XDG_CONFIG_HOME", &self.dir)
            .env("LOCALAPPDATA", &self.dir)
            .env("APPDATA", &self.dir)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        command
    }

    async fn exported(&self) -> Export {
        read_export(&mut self.export()).await
    }

    /// Every name under the fixture's folder, with what a file holds.
    fn everything(&self) -> Vec<(std::path::PathBuf, Vec<u8>)> {
        let mut found = Vec::new();
        let mut folders = vec![self.dir.clone()];
        while let Some(folder) = folders.pop() {
            for entry in std::fs::read_dir(folder).unwrap().flatten() {
                let metadata = entry.path().symlink_metadata().unwrap();
                if metadata.is_dir() {
                    folders.push(entry.path());
                }
                found.push((
                    entry.path(),
                    if metadata.is_file() {
                        std::fs::read(entry.path()).unwrap()
                    } else {
                        Vec::new()
                    },
                ));
            }
        }
        found.sort();
        found
    }
}

async fn read_export(command: &mut Command) -> Export {
    let output = tokio::time::timeout(Duration::from_secs(20), command.output())
        .await
        .expect("the export ends by itself")
        .expect("run the export");
    let export = Export::read(&output.stdout);
    assert_eq!(output.status.success(), export.ended, "{export:?}");
    export
}

/// Hold the export back once it has begun its first file, much larger than
/// what the pipe and the program hold; `meanwhile`; then read the rest.
async fn export_held(fixture: &StopFixture, meanwhile: impl FnOnce()) -> Export {
    let mut child = fixture.export().spawn().expect("run the export");
    let mut stdout = child.stdout.take().unwrap();
    let mut output = vec![0; 100];
    tokio::time::timeout(Duration::from_secs(20), stdout.read_exact(&mut output))
        .await
        .expect("the export begins in time")
        .expect("the export begins");
    meanwhile();
    tokio::time::timeout(Duration::from_secs(20), stdout.read_to_end(&mut output))
        .await
        .expect("the export ends by itself")
        .expect("read the export");
    child.wait().await.expect("the export ends");
    Export::read(&output)
}

/// B3 of #1339: each file ends at the last line end within the size it had
/// when it was opened, whatever the length of its lines.
#[tokio::test]
async fn export_ends_at_a_line() {
    let fixture = StopFixture::new("export-line");
    // Longer than the 64 KiB the program reads at a time, twice over.
    let long = [vec![b'x'; 200_000], b"\r\n".to_vec()].concat();
    let whole = [b"{\"a\":1}\n".as_slice(), &long].concat();
    let cut = [whole.as_slice(), &vec![b'y'; 150_000]].concat();
    fixture.log_files(&[
        (DAILY, &cut),
        ("agent-daemon.2026-12-21.jsonl", b"no line end yet"),
        ("agent-daemon.2026-12-22.jsonl", b""),
        (DETAIL, b"1\n2\n"),
    ]);
    let export = fixture.exported().await;
    assert!(export.ended);
    assert_eq!(export.names(), [DAILY, DETAIL]);
    assert!(export.files[0].1 == whole, "up to its last line end");
    assert_eq!(export.files[1].1, b"1\n2\n");

    // It grows while it is read: what completes its last line came after.
    let big = b"0123456789abcde\n".repeat(200_000);
    let growing = [big.as_slice(), b"half"].concat();
    let logs = fixture.log_files(&[(DAILY, &growing)]);
    let export = export_held(&fixture, || {
        use std::io::Write;
        let mut file = std::fs::File::options()
            .append(true)
            .open(logs.join(DAILY))
            .unwrap();
        file.write_all(b" a line\nand more\n").unwrap();
    })
    .await;
    assert!(export.ended);
    assert!(export.files[0].1 == big, "as it was when it was opened");
    fixture.remove();
}

/// B5 of #1339: the exact names, regular files only, and the folder left as it
/// was, which one that does not exist is too.
#[tokio::test]
async fn export_reads_only_its_names() {
    let fixture = StopFixture::new("export-names");
    let before = fixture.everything();
    let nothing = Export {
        ended: true,
        ..Export::default()
    };
    assert_eq!(fixture.exported().await, nothing);
    assert_eq!(fixture.everything(), before, "no folder made");

    let logs = fixture.log_files(&[
        (DAILY, b"daily\n"),
        ("hub-daemon.log", b"printed\n"),
        ("hub.jsonl", b"hub\n"),
        ("hub-detail.20261220T101112131Z.42.1.jsonl", b"hub\n"),
        ("agent-daemon.2026-12-2.jsonl", b"short\n"),
        ("agent-daemon.2026-12-20.jsonl.old", b"old\n"),
        ("agent-detail.20261220T101112131Z.42.jsonl", b"no number\n"),
        ("agent-detail.lock", b"lock\n"),
    ]);
    std::fs::create_dir(logs.join("channels")).unwrap();
    std::fs::write(logs.join("channels").join(DAILY), b"channel\n").unwrap();
    std::fs::create_dir(logs.join("agent-daemon.2026-12-21.jsonl")).unwrap();
    let before = fixture.everything();
    let export = fixture.exported().await;
    assert!(export.ended);
    assert_eq!(export.files, [(DAILY.to_owned(), b"daily\n".to_vec())]);
    assert_eq!(fixture.everything(), before);

    // Another folder, and the one of the dev channel.
    let other = fixture.dir.join("-other folder");
    std::fs::create_dir(&other).unwrap();
    std::fs::write(other.join(DETAIL), b"other\n").unwrap();
    let mut command = fixture.export();
    command
        .current_dir(&fixture.dir)
        .arg("--logs-dir=-other folder");
    assert_eq!(read_export(&mut command).await.names(), [DETAIL]);
    let dev = fixture.dir.join("lasterm-dev").join("logs");
    std::fs::create_dir_all(&dev).unwrap();
    std::fs::write(dev.join("agent-daemon.2026-12-24.jsonl"), b"dev\n").unwrap();
    let mut command = fixture.export();
    command.args(["--channel", "dev"]);
    let export = read_export(&mut command).await;
    assert_eq!(export.names(), ["agent-daemon.2026-12-24.jsonl"]);
    fixture.remove();
}

/// B5 of #1339: a file gone since it was listed is left out; one that is there
/// and cannot be read, or a folder that cannot, fails the export.
#[tokio::test]
async fn export_tells_a_file_gone_from_one_it_cannot_read() {
    let fixture = StopFixture::new("export-gone");
    let second = "agent-daemon.2026-12-21.jsonl";
    let big = b"0123456789abcde\n".repeat(200_000);
    let logs = fixture.log_files(&[(DAILY, &big), (second, b"gone\n"), (DETAIL, b"kept\n")]);
    let export = export_held(&fixture, || {
        std::fs::remove_file(logs.join(second)).unwrap()
    })
    .await;
    assert!(export.ended);
    assert_eq!(export.names(), [DAILY, DETAIL]);

    std::fs::write(logs.join(second), b"refused\n").unwrap();
    let refused = refuse_reading(&logs.join(second));
    let export = fixture.exported().await;
    assert!(export.failed && !export.ended);
    assert_eq!(export.names(), [DAILY]);
    drop(refused);

    // A folder that is a file cannot be listed, whoever asks.
    let mut command = fixture.export();
    command.arg("--logs-dir").arg(logs.join(DAILY));
    let export = read_export(&mut command).await;
    assert!(export.failed && export.files.is_empty());

    // Nor is a file gone because nothing can be said of it.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = |mode| std::fs::Permissions::from_mode(mode);
        std::fs::set_permissions(&logs, mode(0o600)).unwrap();
        let export = fixture.exported().await;
        std::fs::set_permissions(&logs, mode(0o700)).unwrap();
        assert!(export.failed && export.files.is_empty());
    }
    fixture.remove();
}

/// Make `path` a file nobody can open, until what is returned is dropped.
#[cfg(windows)]
fn refuse_reading(path: &std::path::Path) -> Option<std::fs::File> {
    use std::os::windows::fs::OpenOptionsExt;
    std::fs::File::options()
        .read(true)
        .share_mode(0)
        .open(path)
        .map(Some)
        .unwrap()
}

#[cfg(unix)]
fn refuse_reading(path: &std::path::Path) -> Option<std::fs::File> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o000)).unwrap();
    assert!(
        std::fs::File::open(path).is_err(),
        "this test needs an account that file modes hold back, not root"
    );
    None
}

/// S3 of #1339: a link under an accepted name is not followed, and a FIFO under
/// one does not hold the export.
#[tokio::test]
async fn export_follows_no_link() {
    let fixture = StopFixture::new("export-link");
    let outside = fixture.dir.join("outside.txt");
    std::fs::write(&outside, b"SECRET\n").unwrap();
    let logs = fixture.log_files(&[(DAILY, b"daily\n")]);
    let link = logs.join("agent-daemon.2026-12-19.jsonl");
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&outside, &link).unwrap();
        let fifo = std::process::Command::new("mkfifo")
            .arg(logs.join(DETAIL))
            .status()
            .unwrap();
        assert!(fifo.success());
    }
    #[cfg(windows)]
    if let Err(error) = std::os::windows::fs::symlink_file(&outside, &link) {
        // 1314: this account may not make links, and a junction is a folder's.
        assert_eq!(error.raw_os_error(), Some(1314), "{error}");
        assert!(std::env::var_os("CI").is_none(), "CI makes links");
        eprintln!("skipped: this account may not make links");
        return;
    }
    let output = fixture.export().output().await.unwrap();
    assert!(!holds(&String::from_utf8_lossy(&output.stdout), "SECRET"));
    let export = Export::read(&output.stdout);
    assert!(export.ended);
    assert_eq!(export.files, [(DAILY.to_owned(), b"daily\n".to_vec())]);
    fixture.remove();
}

/// L2 of #1339: once nobody reads its output, the export ends.
#[tokio::test]
async fn export_ends_when_its_output_is_closed() {
    let fixture = StopFixture::new("export-closed");
    fixture.log_files(&[(DAILY, &b"0123456789abcde\n".repeat(200_000))]);
    let mut child = fixture.export().spawn().expect("run the export");
    let mut stdout = child.stdout.take().unwrap();
    stdout.read_exact(&mut [0; 100]).await.expect("it begins");
    drop(stdout);
    let status = tokio::time::timeout(Duration::from_secs(20), child.wait())
        .await
        .expect("it ends")
        .unwrap();
    assert!(!status.success());
    fixture.remove();
}
