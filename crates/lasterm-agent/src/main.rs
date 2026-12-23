mod away;
mod batch;
mod charsets;
mod color_veto;
mod cwd;
mod daemon;
mod detach;
mod detail;
mod detail_files;
mod elevation;
mod environment;
mod expand;
mod export_logs;
mod files;
mod flow;
mod framing;
mod handler;
mod headless;
mod identity;
mod input;
mod input_modes;
mod logging;
mod output_cut;
mod owner;
mod platform_dirs;
mod process;
mod protocol;
mod pty;
mod relay;
mod report_directory;
mod shell;
#[cfg(unix)]
mod socket_dir;

use clap::Parser;
use clap::ValueEnum;

#[derive(Parser)]
#[command(name = "lasterm-agent", version)]
struct Cli {
    /// Run in stdio mode (default, used by hub LocalAgent)
    #[arg(long)]
    stdio: bool,

    /// Run as daemon (UDS server mode)
    #[arg(long)]
    daemon: bool,

    /// Socket path for daemon mode
    #[arg(long)]
    socket: Option<String>,

    /// Seconds to stay up holding no terminals with no hub connected, before
    /// exiting. 0 never exits, which is what a daemon started beside its hub
    /// wants; a daemon left on a machine the hub merely reaches should not
    /// outlive its purpose (daemon mode).
    #[arg(long, default_value_t = 0)]
    idle_timeout: u64,

    /// Stop the process described by the matching local daemon record. This does not prove that process still owns the endpoint. Unix requests graceful shutdown; Windows terminates it, so no exit record is written. Prints `stopped`, or `not running` when no record names a live process and nothing listens on the endpoint (a record whose process is gone is removed); both exit 0. This does not check for a hub; a live hub may relaunch it.
    #[arg(long, conflicts_with_all = ["daemon", "stdio"])]
    stop: bool,

    /// Relay this process's stdin and stdout to a running daemon's socket, or
    /// named pipe on Windows, and nothing else: how a hub reaches a remote
    /// daemon where its SSH server carries no channel to that endpoint (#755).
    /// Connects to `--socket`, else the channel's default endpoint. stderr
    /// carries `lasterm-attach:` lines, and a plain line saying why after a
    /// failure; the exit status is 0 once a
    /// connection ended, 3 when nothing listens, 4 when the endpoint refused
    /// this account, 6 when a pipe stayed busy, 1 otherwise.
    #[arg(long, conflicts_with_all = ["daemon", "stdio", "stop"])]
    attach: bool,

    /// Windows only: start the daemon outside this SSH session's job, so that
    /// it outlives the connection, then exit without running it here (#755).
    /// stderr carries one `lasterm-detach:` line; the exit status is 0 once
    /// started, 5 when the session's job forbids it, 1 otherwise.
    #[arg(long, requires = "daemon")]
    detach: bool,

    /// Milliseconds `--attach` keeps trying an endpoint nothing listens on yet,
    /// for a daemon that is still starting. 0 tries once.
    #[arg(long, value_name = "MS", default_value_t = 0, requires = "attach")]
    wait: u64,

    /// Write this agent's log files to standard output and exit: how a hub
    /// downloads them (#1339). Connects to nothing, and writes no file and no
    /// log line. The form of the output is in docs/PROTOCOL.md; only its `end`
    /// says that everything was given.
    #[arg(long, conflicts_with_all = ["daemon", "stdio", "stop", "attach"])]
    export_logs: bool,

    /// The folder `--export-logs` reads, else this agent's own logs folder on
    /// its `--channel`.
    #[arg(long, value_name = "FOLDER", requires = "export_logs")]
    logs_dir: Option<std::path::PathBuf>,

    /// Agent tracing level from the shared [logging] contract
    #[arg(long = "log-level", value_enum, default_value = "info")]
    log_level: LogLevel,

    /// Agent tracing line format from the shared [logging] contract
    #[arg(long = "format", value_enum, default_value = "jsonl")]
    format: LogFormat,

    /// Daemon log files kept, one per day with something logged; 0 keeps them
    /// all (daemon mode). The hub passes `[logging] agent_files_kept`.
    #[arg(long = "log-files-kept", value_name = "COUNT", default_value_t = logging::DEFAULT_FILES_KEPT)]
    log_files_kept: u32,

    /// The build channel whose directories and default pipe this agent uses:
    /// `dev` for the local daemon of a development hub, so it never meets the
    /// Store build's. Absent, release.
    #[arg(long, value_enum, default_value = "release")]
    channel: platform_dirs::Channel,
}

#[derive(Copy, Clone, Debug, Eq, PartialEq, ValueEnum)]
enum LogFormat {
    Text,
    Jsonl,
}

#[derive(Copy, Clone, Debug, Eq, PartialEq, ValueEnum)]
enum LogLevel {
    Trace,
    Debug,
    Info,
    Warn,
    Error,
}

impl LogLevel {
    fn as_str(self) -> &'static str {
        match self {
            Self::Trace => "trace",
            Self::Debug => "debug",
            Self::Info => "info",
            Self::Warn => "warn",
            Self::Error => "error",
        }
    }
}

#[derive(Copy, Clone, Debug, Eq, PartialEq)]
struct LoggingConfig {
    level: LogLevel,
    format: LogFormat,
    files_kept: u32,
}

impl From<&Cli> for LoggingConfig {
    fn from(cli: &Cli) -> Self {
        Self {
            level: cli.log_level,
            format: cli.format,
            files_kept: cli.log_files_kept,
        }
    }
}

/// After a graceful-stop request, give the daemon this long to leave its
/// accept loop and tear down terminal workloads. Exiting after the bound is
/// correct because a wedged agent that cannot be stopped is worse than an
/// operator having to clean up its remaining local process tree manually.
const DAEMON_GRACEFUL_SHUTDOWN_DEADLINE: std::time::Duration = std::time::Duration::from_secs(10);

#[derive(Debug, Eq, PartialEq)]
enum ForcedShutdown {
    SecondSignal,
    DeadlineElapsed,
}

#[cfg(unix)]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
enum UnixShutdownSignal {
    Sigterm,
    Sigint,
}

#[cfg(unix)]
impl UnixShutdownSignal {
    fn name(self) -> &'static str {
        match self {
            Self::Sigterm => "SIGTERM",
            Self::Sigint => "SIGINT",
        }
    }
}

async fn wait_for_second_signal_or_deadline<F, D>(second_signal: F, deadline: D) -> ForcedShutdown
where
    F: std::future::Future<Output = ()>,
    D: std::future::Future<Output = ()>,
{
    tokio::select! {
        biased;
        _ = second_signal => ForcedShutdown::SecondSignal,
        _ = deadline => ForcedShutdown::DeadlineElapsed,
    }
}

/// Await either installed signal. Returning `None` means neither handler was
/// installed, so the caller must not pretend a shutdown request can arrive.
#[cfg(unix)]
async fn wait_for_available_signal<F, G, T, U>(
    first: Option<F>,
    second: Option<G>,
) -> Option<UnixShutdownSignal>
where
    F: std::future::Future<Output = T>,
    G: std::future::Future<Output = U>,
{
    match (first, second) {
        (Some(first), Some(second)) => {
            tokio::select! {
                _ = first => Some(UnixShutdownSignal::Sigterm),
                _ = second => Some(UnixShutdownSignal::Sigint),
            }
        }
        (Some(first), None) => {
            first.await;
            Some(UnixShutdownSignal::Sigterm)
        }
        (None, Some(second)) => {
            second.await;
            Some(UnixShutdownSignal::Sigint)
        }
        (None, None) => None,
    }
}

/// Wait until a hub's STOP has asked the daemon to stop (#127). The signal task
/// holds a sender of that channel, so it stays open while this waits.
async fn stop_requested_by_hub(requests: &mut tokio::sync::watch::Receiver<bool>) {
    if requests.wait_for(|requested| *requested).await.is_err() {
        std::future::pending::<()>().await;
    }
}

/// `--detach` is a usage error outside Windows: a POSIX launch detaches
/// through the shell (`setsid`, `nohup`).
fn refuse_detach_off_windows(cli: &Cli, windows: bool) -> Result<(), clap::Error> {
    if cli.detach && !windows {
        use clap::CommandFactory;
        return Err(Cli::command().error(
            clap::error::ErrorKind::ArgumentConflict,
            detach::POSIX_REFUSAL,
        ));
    }
    Ok(())
}

fn daemon_process_exit_status(result: &std::io::Result<pty::DestroyAllSummary>) -> i32 {
    match result {
        Ok(summary) => daemon::teardown_exit_status(summary),
        Err(_) => 1,
    }
}

fn main() -> std::io::Result<()> {
    // Before the runtime starts a single thread. Changing the environment of a
    // process that already has threads is the one thing this must not do: the
    // PTY spawn reads that same environment to build each child's, and Rust
    // makes the call `unsafe` from the 2024 edition for exactly that reason.
    // Done from inside the runtime, the agent wedged — accepting connections,
    // answering no SPAWN — and every terminal in the window went quiet.
    let stripped = color_veto::strip_inherited_from_process();

    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?
        .block_on(run(stripped))
}

async fn run(stripped: Vec<&'static str>) -> std::io::Result<()> {
    // Parse CLI args
    let cli = Cli::parse();
    if let Err(error) = refuse_detach_off_windows(&cli, cfg!(windows)) {
        error.exit();
    }
    // Before anything resolves a directory: the log, the records, auth.json.
    platform_dirs::set_channel(cli.channel);
    let logging_config = LoggingConfig::from(&cli);

    // The relay logs nothing: its stderr carries the outcome lines a hub reads,
    // and nothing else may land between them (#755).
    if cli.attach {
        let socket = cli.socket;
        let status = relay::run(
            move || match socket {
                Some(socket) => Ok(socket),
                None => default_socket_path(),
            },
            std::time::Duration::from_millis(cli.wait),
        )
        .await;
        std::process::exit(status);
    }

    // Nor does the export: its output is for a hub, and the logs folder it
    // reads stays as it is (#1339).
    if cli.export_logs {
        std::process::exit(export_logs::run(cli.logs_dir));
    }

    // Like the relay, the launcher logs nothing: its stderr carries the
    // outcome line a hub reads. The daemon it starts logs as usual.
    #[cfg(windows)]
    if cli.detach {
        std::process::exit(detach::run());
    }

    init_tracing(logging_config, cli.daemon)?;

    if !stripped.is_empty() {
        tracing::info!(variables = ?stripped, "not passing these on to spawned shells");
    }

    if cli.stop {
        let socket = match cli.socket {
            Some(socket) => socket,
            None => default_socket_path()?,
        };
        #[cfg(windows)]
        daemon::require_pipe_name(&socket)?;
        let socket_identity = identity::socket_identity(&socket);
        let outcome = identity::stop(
            &identity::state_dir_for_socket(&socket_identity)?,
            &socket_identity,
            DAEMON_GRACEFUL_SHUTDOWN_DEADLINE,
        )?;
        println!("{}", outcome.words());
        if outcome.succeeded() {
            return Ok(());
        }
        // A request only succeeds once the record's exact identity is gone, or
        // when no record names a live process and nothing listens on the
        // endpoint (#871). Delivery is not success, nor is a record naming some
        // other live process, nor an endpoint taken by a daemon no record names.
        std::process::exit(1);
    }

    // From here on, a hub can turn detailed logging on (#1339).
    detail::install(logging::logs_dir());

    if cli.daemon {
        // Resolve socket path — platform-specific default when not provided via --socket
        let socket = match cli.socket {
            Some(socket) => socket,
            None => default_socket_path()?,
        };

        // The socket's directory must exist and be this user's own before
        // anything goes in it: the identity record is written there, and a hub
        // looks for this daemon's socket there. A missing one, such as
        // /run/user/1000/lasterm/ on a freshly booted WSL2 instance, is created
        // 0700 (socket_dir.rs). A named pipe (Windows) has no directory.
        #[cfg(unix)]
        if let Err(error) = socket_dir::ensure_private_socket_dir_for(std::path::Path::new(&socket))
        {
            tracing::error!(%error, "the daemon's socket directory is refused");
            return Err(error);
        }

        #[cfg(windows)]
        daemon::require_pipe_name(&socket)?;
        let socket_identity = identity::socket_identity(&socket);
        let identity_state_dir = identity::state_dir_for_socket(&socket_identity)?;
        let daemon_identity = daemon_identity_for_endpoint(socket_identity, &identity_state_dir)?;

        let (shutdown_tx, shutdown_rx) = daemon::shutdown_channel();
        let cleanup_shutdown_tx = shutdown_tx.clone();
        // A hub's STOP asks through the same channel. The signal task watches
        // it, so that a STOP takes the path a signal takes: recorded as a
        // requested stop, and bounded by the same deadline (#127).
        let mut hub_stop = shutdown_tx.subscribe();
        let stop_requested = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));

        #[cfg(unix)]
        // A record must never advertise SIGTERM stoppability before the handler
        // exists. SIGINT is useful for an interactive operator, but SIGTERM is
        // the protocol the stopper sends, so its installation is mandatory.
        let mut sigterm =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
        #[cfg(unix)]
        let mut sigint = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt())
            .map_err(|error| {
                tracing::error!(%error, "SIGINT handler unavailable; SIGTERM remains available for daemon shutdown");
                error
            })
            .ok();

        // The signal task only asks the daemon loop to stop. The loop owns the
        // PtyManager, so it is the only place that can perform its full sweep.
        let signal_stop_requested = std::sync::Arc::clone(&stop_requested);
        let mut signal_task = tokio::spawn(async move {
            #[cfg(unix)]
            {
                let first_signal = tokio::select! {
                    signal = wait_for_available_signal(
                        Some(sigterm.recv()),
                        sigint.as_mut().map(|signal| signal.recv()),
                    ) => match signal {
                        Some(signal) => signal.name(),
                        None => {
                            tracing::error!("no Unix termination handlers installed; only a hub's STOP can stop this daemon");
                            stop_requested_by_hub(&mut hub_stop).await;
                            "STOP"
                        }
                    },
                    _ = stop_requested_by_hub(&mut hub_stop) => "STOP",
                };
                tracing::info!(
                    signal = first_signal,
                    "shutdown signal received, requesting daemon shutdown"
                );
                let deadline = tokio::time::sleep(DAEMON_GRACEFUL_SHUTDOWN_DEADLINE);
                tokio::pin!(deadline);
                signal_stop_requested.store(true, std::sync::atomic::Ordering::SeqCst);
                let _ = shutdown_tx.send(true);
                crate::elevation::cleanup_all();

                // Two identical Unix signals can coalesce into one pending
                // notification; SIGTERM followed by SIGINT reliably reaches
                // this immediate-exit path, but two of the same may not.
                wait_for_second_signal_or_deadline(
                    async {
                        let _ = wait_for_available_signal(
                            Some(sigterm.recv()),
                            sigint.as_mut().map(|signal| signal.recv()),
                        )
                        .await;
                    },
                    &mut deadline,
                )
                .await
            }
            #[cfg(not(unix))]
            {
                let first_signal = tokio::select! {
                    result = tokio::signal::ctrl_c() => match result {
                        Ok(()) => "Ctrl+C",
                        Err(error) => {
                            tracing::error!(%error, "Ctrl+C handler unavailable; only a hub's STOP can stop this daemon");
                            stop_requested_by_hub(&mut hub_stop).await;
                            "STOP"
                        }
                    },
                    _ = stop_requested_by_hub(&mut hub_stop) => "STOP",
                };
                tracing::info!(
                    signal = first_signal,
                    "shutdown signal received, requesting daemon shutdown"
                );
                let deadline = tokio::time::sleep(DAEMON_GRACEFUL_SHUTDOWN_DEADLINE);
                tokio::pin!(deadline);
                signal_stop_requested.store(true, std::sync::atomic::Ordering::SeqCst);
                let _ = shutdown_tx.send(true);
                crate::elevation::cleanup_all();
                wait_for_second_signal_or_deadline(
                    async {
                        if let Err(error) = tokio::signal::ctrl_c().await {
                            tracing::error!(%error, "second Ctrl+C handler unavailable; waiting for shutdown deadline");
                            std::future::pending::<()>().await;
                        }
                    },
                    &mut deadline,
                )
                .await
            }
        });

        let (endpoint_bound_tx, endpoint_bound_rx) = tokio::sync::oneshot::channel();
        let idle_timeout = match cli.idle_timeout {
            0 => None,
            seconds => Some(std::time::Duration::from_secs(seconds)),
        };
        let mut daemon_task = tokio::spawn(daemon::run_daemon(
            socket,
            shutdown_rx,
            Some(endpoint_bound_tx),
            idle_timeout,
        ));
        if endpoint_bound_rx.await.is_err() {
            signal_task.abort();
            return match daemon_task.await {
                Ok(Err(error)) => Err(error),
                Ok(Ok(_)) => Err(std::io::Error::other(
                    "daemon exited before reporting its bound endpoint",
                )),
                Err(error) => Err(std::io::Error::other(format!(
                    "daemon task failed before binding its endpoint: {error}"
                ))),
            };
        }
        if let Some(daemon_identity) = daemon_identity.as_ref() {
            if let Err(error) = identity::write_live_record(&identity_state_dir, daemon_identity) {
                signal_task.abort();
                let _ = cleanup_shutdown_tx.send(true);
                let _ = daemon_task.await;
                // An atomic publication can report a post-rename directory
                // sync failure. Remove only a record that still names this
                // attempt.
                let _ = identity::remove_live_record(&identity_state_dir, daemon_identity);
                return Err(error);
            }
        }
        tokio::select! {
            biased;
            result = &mut daemon_task => {
                signal_task.abort();
                match result {
                    Ok(Ok(summary)) => {
                        let result = Ok(summary);
                        let identity_cleanup_status = match daemon_identity {
                            Some(daemon_identity) => match write_clean_exit_record(
                                &identity_state_dir,
                                daemon_identity,
                                stop_requested.load(std::sync::atomic::Ordering::SeqCst),
                                &result,
                            ) {
                                Ok(()) => 0,
                                Err(error) => {
                                    tracing::error!(%error, "daemon identity cleanup was not confirmed");
                                    1
                                }
                            },
                            None => 0,
                        };
                        exit(
                            daemon_process_exit_status(&result).max(identity_cleanup_status),
                        );
                    }
                    Ok(Err(error)) => {
                        tracing::error!(%error, "daemon failed before clean shutdown could be confirmed");
                        exit(1);
                    }
                    Err(error) => {
                        tracing::error!(%error, "daemon task failed before terminal teardown could be confirmed");
                        exit(1);
                    }
                }
            }
            forced_shutdown = &mut signal_task => {
                let forced_shutdown = forced_shutdown.expect("signal task must not panic");
                let status = match forced_shutdown {
                    ForcedShutdown::SecondSignal => {
                        tracing::warn!("second shutdown signal received before teardown completion; exiting unconfirmed without an exit record");
                        1
                    }
                    ForcedShutdown::DeadlineElapsed => {
                        tracing::error!(
                            deadline = ?DAEMON_GRACEFUL_SHUTDOWN_DEADLINE,
                            "daemon did not finish teardown before the shutdown deadline; exiting anyway"
                        );
                        1
                    }
                };
                // A forced path interrupted confirmation, so it cannot report success.
                // Nor does it wait for detailed logging: its time is over.
                std::process::exit(status);
            }
        }
    } else {
        // Stdio mode — on Windows, prevent ConPTY children from inheriting
        // our stdout pipe (which carries the MessagePack protocol stream).
        #[cfg(windows)]
        protect_stdio_handles();

        let ended = handler::run_stdio().await;
        detail::finish();
        std::process::exit(handler::stdio_exit_status(&ended?));
    }
}

/// End the process, once what detailed logging has still to write is written.
fn exit(status: i32) -> ! {
    detail::finish();
    std::process::exit(status)
}

fn default_socket_path() -> std::io::Result<String> {
    default_socket_path_for(platform_dirs::channel())
}

/// The default endpoint of `channel`'s daemon: its pipe on Windows, its state
/// directory's `agent.socket` elsewhere (#1084).
fn default_socket_path_for(channel: platform_dirs::Channel) -> std::io::Result<String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        let state_dir = platform_dirs::lasterm_dir_for(platform_dirs::DirKind::State, channel)?;
        // Owner-only, as the daemon requires of its socket's directory.
        let _ = std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&state_dir);
        Ok(state_dir
            .join("agent.socket")
            .to_string_lossy()
            .into_owned())
    }
    #[cfg(windows)]
    {
        let username = std::env::var("USERNAME").unwrap_or_else(|_| "default".into());
        Ok(platform_dirs::default_pipe_name(channel, &username))
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = channel;
        Ok("/tmp/lasterm-agent.socket".into())
    }
}

/// A daemon may run without an identity when this platform cannot make a safe
/// process fingerprint or its requested record directory is not account-private.
fn daemon_identity_for_endpoint(
    socket_identity: String,
    state_dir: &std::path::Path,
) -> std::io::Result<Option<identity::IdentityRecord>> {
    match identity::create_identity(socket_identity) {
        Ok(identity) => match identity::ensure_private_state_dir(state_dir) {
            Ok(()) => Ok(Some(identity)),
            Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => {
                tracing::warn!(%error, "daemon identity will not be published; --stop is unavailable for this endpoint");
                Ok(None)
            }
            Err(error) => Err(error),
        },
        Err(error) if error.kind() == std::io::ErrorKind::Unsupported => {
            tracing::warn!(%error, "daemon identity will not be published because this platform has no safe process fingerprint; --stop is unavailable");
            Ok(None)
        }
        Err(error) => Err(error),
    }
}

fn write_clean_exit_record(
    state_dir: &std::path::Path,
    daemon_identity: identity::IdentityRecord,
    stop_requested: bool,
    result: &std::io::Result<pty::DestroyAllSummary>,
) -> std::io::Result<()> {
    let (outcome, unconfirmed_terminals) = match result {
        Ok(summary) if summary.unresolved.is_empty() => ("stopped".to_string(), Vec::new()),
        Ok(summary) => (
            "unconfirmed terminals".to_string(),
            summary
                .unresolved
                .iter()
                .map(|channel| format!("{}:{}", channel.channel_id, channel.pid))
                .collect(),
        ),
        Err(error) => (format!("daemon error: {error}"), Vec::new()),
    };
    let exit = identity::ExitRecord {
        identity: daemon_identity,
        stop_requested,
        forced: false,
        outcome,
        unconfirmed_terminals,
    };
    identity::write_exit_record(state_dir, &exit)?;
    identity::remove_live_record(state_dir, &exit.identity)
}

fn init_tracing(config: LoggingConfig, daemon: bool) -> std::io::Result<()> {
    if daemon {
        // Daemon mode writes one file a day in its own log directory (#646);
        // stdio mode writes to stderr.
        let log = logging::DaemonLog::open(&logging::daemon_log_dir()?, config.files_kept)?;
        let log_dir = log.dir().to_path_buf();
        // Before the subscriber exists: what it could not delete is said once
        // it does.
        let not_deleted = log.prune();
        subscribe(config, log);
        tracing::info!(
            log_dir = %log_dir.display(),
            files_kept = config.files_kept,
            "daemon log opened, one file a day"
        );
        logging::warn_not_deleted(&not_deleted);
    } else {
        subscribe(config, std::io::stderr);
    }
    Ok(())
}

/// Send the usual log to `writer`, at the level and in the format asked for.
/// Detailed logging has a level and files of its own (`detail.rs`): the one
/// thing it takes from here is what the terminal library says on Windows.
fn subscribe<W>(config: LoggingConfig, writer: W)
where
    W: for<'a> tracing_subscriber::fmt::MakeWriter<'a> + Send + Sync + 'static,
{
    use tracing_subscriber::prelude::*;

    let filter = env_filter(config.level);
    let usual = tracing_subscriber::fmt::layer().with_writer(writer);
    let usual = match config.format {
        LogFormat::Jsonl => usual.json().with_filter(filter).boxed(),
        LogFormat::Text => usual.with_target(false).with_filter(filter).boxed(),
    };
    let subscriber = tracing_subscriber::registry().with(usual);
    #[cfg(windows)]
    let subscriber = subscriber.with(
        detail::LaunchLines.with_filter(
            tracing_subscriber::filter::Targets::new()
                .with_target("async_xpty::windows::spawn", tracing::Level::DEBUG),
        ),
    );
    subscriber.init();
}

fn env_filter(level: LogLevel) -> tracing_subscriber::EnvFilter {
    tracing_subscriber::EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| default_env_filter(level))
}

fn default_env_filter(level: LogLevel) -> tracing_subscriber::EnvFilter {
    let level = level.as_str();
    #[cfg(windows)]
    let filter = format!("lasterm_agent={level},async_xpty::windows::spawn={level}");
    #[cfg(not(windows))]
    let filter = format!("lasterm_agent={level}");
    filter.into()
}

/// Replace stdout/stderr with non-inheritable duplicates.
///
/// When the hub spawns us with stdio pipes, Node.js creates inheritable handles.
/// `CreatePseudoConsole` internally spawns `conhost.exe` which inherits all
/// inheritable handles from the calling process — including our stdout pipe.
/// This causes ConPTY child output (e.g. cmd.exe banner) to leak onto our
/// stdout, corrupting the MessagePack protocol stream.
///
/// Simply clearing `HANDLE_FLAG_INHERIT` is not sufficient — conhost.exe may
/// bypass this flag. Instead, we DuplicateHandle each handle as non-inheritable,
/// close the original, and replace it via SetStdHandle. This ensures no
/// inheritable copy of our stdout pipe exists for conhost to find.
#[cfg(windows)]
fn protect_stdio_handles() {
    use windows_sys::Win32::Foundation::{
        CloseHandle, DuplicateHandle, DUPLICATE_SAME_ACCESS, INVALID_HANDLE_VALUE,
    };
    use windows_sys::Win32::System::Console::{
        GetStdHandle, SetStdHandle, STD_ERROR_HANDLE, STD_OUTPUT_HANDLE,
    };
    use windows_sys::Win32::System::Threading::GetCurrentProcess;

    unsafe {
        let current = GetCurrentProcess();
        for std_id in [STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
            let old = GetStdHandle(std_id);
            if old.is_null() || old == INVALID_HANDLE_VALUE {
                continue;
            }
            let mut new_handle = INVALID_HANDLE_VALUE;
            let ok = DuplicateHandle(
                current,
                old,
                current,
                &mut new_handle,
                0,
                0, // bInheritHandle = FALSE
                DUPLICATE_SAME_ACCESS,
            );
            if ok != 0 && new_handle != INVALID_HANDLE_VALUE {
                CloseHandle(old);
                SetStdHandle(std_id, new_handle);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn default_filter_captures_conpty_spawn_failures_and_controls_retry_noise() {
        use tracing_subscriber::prelude::*;

        for (filter_level, debug_enabled) in [(LogLevel::Info, false), (LogLevel::Debug, true)] {
            let subscriber = tracing_subscriber::registry().with(default_env_filter(filter_level));
            tracing::subscriber::with_default(subscriber, || {
                assert!(
                    tracing::enabled!(target: "async_xpty::windows::spawn", tracing::Level::WARN)
                );
                assert_eq!(
                    tracing::enabled!(target: "async_xpty::windows::spawn", tracing::Level::DEBUG),
                    debug_enabled
                );
            });
        }
    }

    #[test]
    fn logging_config_defaults_to_jsonl_info() {
        let cli = Cli::try_parse_from(["lasterm-agent"]).unwrap();
        let config = LoggingConfig::from(&cli);

        assert_eq!(config.level, LogLevel::Info);
        assert_eq!(config.format, LogFormat::Jsonl);
        assert_eq!(config.files_kept, logging::DEFAULT_FILES_KEPT);
    }

    // #1084. Mutation: the default endpoint left spelled `lasterm`.
    #[test]
    fn the_default_endpoint_follows_the_channel() {
        let dev = default_socket_path_for(platform_dirs::Channel::Dev).unwrap();
        let release = default_socket_path_for(platform_dirs::Channel::Release).unwrap();
        #[cfg(windows)]
        {
            assert!(dev.starts_with(r"\\.\pipe\lasterm-dev-agent-"), "{dev}");
            assert!(release.starts_with(r"\\.\pipe\lasterm-agent-"), "{release}");
        }
        #[cfg(unix)]
        {
            assert!(dev.ends_with("/lasterm-dev/agent.socket"), "{dev}");
            assert!(release.ends_with("/lasterm/agent.socket"), "{release}");
        }
    }

    // #1084: what the dev hub passes, and what an argv without it means.
    #[test]
    fn the_channel_flag_selects_dev_and_defaults_to_release() {
        let dev = Cli::try_parse_from(["lasterm-agent", "--daemon", "--channel", "dev"]).unwrap();
        assert_eq!(dev.channel, platform_dirs::Channel::Dev);
        let stop = Cli::try_parse_from(["lasterm-agent", "--stop", "--channel", "dev"]).unwrap();
        assert_eq!(stop.channel, platform_dirs::Channel::Dev);
        let none = Cli::try_parse_from(["lasterm-agent", "--daemon"]).unwrap();
        assert_eq!(none.channel, platform_dirs::Channel::Release);
    }

    // #755 AC-R8: the relay is a mode of its own. Mutation: a dropped
    // `conflicts_with_all`.
    #[test]
    fn attach_conflicts_with_the_other_modes() {
        for other in ["--daemon", "--stdio", "--stop"] {
            let parsed = Cli::try_parse_from(["lasterm-agent", "--attach", other]);
            assert!(parsed.is_err(), "--attach {other} was accepted");
        }
        assert!(Cli::try_parse_from(["lasterm-agent", "--wait", "5"]).is_err());
        let attach = Cli::try_parse_from(["lasterm-agent", "--attach", "--wait", "5"]).unwrap();
        assert!(attach.attach);
        assert_eq!(attach.wait, 5);
    }

    // #755: `--detach` belongs to `--daemon`, and only Windows takes it
    // (AC-D3). Mutation: a POSIX agent accepting it.
    #[test]
    fn detach_is_a_windows_daemon_flag() {
        assert!(Cli::try_parse_from(["lasterm-agent", "--detach"]).is_err());
        let cli = Cli::try_parse_from(["lasterm-agent", "--daemon", "--detach"]).unwrap();
        assert!(cli.detach);
        assert!(refuse_detach_off_windows(&cli, true).is_ok());
        let error = refuse_detach_off_windows(&cli, false).expect_err("POSIX refuses --detach");
        assert_eq!(error.exit_code(), 2);
        assert!(
            error
                .to_string()
                .contains("--detach is for Windows; a POSIX launch detaches through the shell"),
            "{error}"
        );
    }

    #[test]
    fn logging_config_reads_the_files_kept() {
        for (given, kept) in [("0", 0), ("30", 30)] {
            let cli = Cli::try_parse_from(["lasterm-agent", "--daemon", "--log-files-kept", given])
                .unwrap();
            assert_eq!(LoggingConfig::from(&cli).files_kept, kept);
        }
        assert!(Cli::try_parse_from(["lasterm-agent", "--log-files-kept", "-1"]).is_err());
    }

    /// The hub asks a remote binary's `--help` for the flag before passing it,
    /// since an agent older than the hub would refuse it and never listen.
    #[test]
    fn help_names_the_files_kept_flag_the_hub_looks_for() {
        use clap::CommandFactory;
        let help = Cli::command().render_long_help().to_string();

        assert!(help.contains("--log-files-kept"), "{help}");
    }

    #[test]
    fn logging_config_reads_cli_level_and_format() {
        let cli = Cli::try_parse_from([
            "lasterm-agent",
            "--daemon",
            "--log-level",
            "debug",
            "--format",
            "text",
        ])
        .unwrap();
        let config = LoggingConfig::from(&cli);

        assert_eq!(config.level, LogLevel::Debug);
        assert_eq!(config.format, LogFormat::Text);
    }

    #[tokio::test(start_paused = true)]
    async fn hard_shutdown_deadline_fires_when_daemon_does_not_return() {
        let wait = tokio::spawn(async {
            let daemon_never_returns = std::future::pending::<()>();
            tokio::pin!(daemon_never_returns);
            tokio::select! {
                _ = &mut daemon_never_returns => unreachable!("fixture daemon must remain wedged"),
                forced_shutdown = wait_for_second_signal_or_deadline(
                    std::future::pending(),
                    tokio::time::sleep(DAEMON_GRACEFUL_SHUTDOWN_DEADLINE),
                ) => forced_shutdown,
            }
        });
        tokio::task::yield_now().await;
        tokio::time::advance(DAEMON_GRACEFUL_SHUTDOWN_DEADLINE).await;

        assert_eq!(
            wait.await.unwrap(),
            ForcedShutdown::DeadlineElapsed,
            "a wedged daemon must resolve the wait to DeadlineElapsed rather than hang"
        );
        // This covers the decision, not the wiring: main turns DeadlineElapsed
        // into std::process::exit(1), because the deadline interrupted terminal
        // confirmation and cannot truthfully report a clean shutdown.
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_installed_signal_still_requests_shutdown_when_its_sibling_is_unavailable() {
        let (installed_tx, installed_rx) = tokio::sync::oneshot::channel::<()>();
        let wait = tokio::spawn(wait_for_available_signal(
            Some(installed_rx),
            None::<std::future::Pending<()>>,
        ));

        installed_tx
            .send(())
            .expect("installed signal waiter must still be polled");
        assert_eq!(
            wait.await.expect("signal waiter task must not panic"),
            Some(UnixShutdownSignal::Sigterm)
        );

        // Mutation caught: parking as soon as either registration fails leaves
        // the successfully installed signal unpolled and this task never ends.
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn daemon_that_cannot_start_has_a_failing_process_status() {
        let (_shutdown_tx, shutdown_rx) = daemon::shutdown_channel();
        let result = daemon::run_daemon("x".repeat(101), shutdown_rx, None, None).await;

        assert!(
            result.is_err(),
            "overlong socket path must prevent daemon startup"
        );
        assert_eq!(daemon_process_exit_status(&result), 1);
    }

    #[cfg(all(unix, not(any(target_os = "linux", target_os = "macos"))))]
    #[test]
    fn daemon_without_a_safe_fingerprint_starts_without_an_identity() {
        let state_dir =
            std::env::temp_dir().join(format!("lasterm-agent-{}", ulid::Ulid::generate()));
        std::fs::create_dir_all(&state_dir).expect("create state directory");
        assert!(daemon_identity_for_endpoint("socket".into(), &state_dir)
            .expect("unsupported fingerprint must not fail daemon startup")
            .is_none());
        std::fs::remove_dir_all(state_dir).expect("remove state directory");
        // Mutation caught: propagating an unsupported process fingerprint
        // rejects daemon mode instead of merely disabling --stop.
    }
}
