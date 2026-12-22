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
