# lasterm — Architecture Specification

> Version: 0.1.0 (MVP)
> Status: draft
> Last updated: 2026-11-07

## 1. Vision

lasterm is a **local-first session terminal platform** that lets developers and SREs manage persistent terminal sessions across local and remote machines from a modern web UI. Sessions survive client disconnects and device switches; local sessions also survive hub restarts. Remote sessions survive a dropped SSH connection and a hub restart on hosts that keep an agent running (§ 3.2); elsewhere their shells end with the connection.

**Core differentiators:**
- Hub owns state (cache + snapshot) independently of UI clients
- SSH transport, on stdio or through a remote daemon's socket — zero ports opened on remote machines
- Discord-style UI with per-host visual identity
- Remote visual hints — agents can impose badges/themes on their terminals (designed, not wired today: § 4.4)
- Config cascade — 4-layer deep merge (defaults → user TOML → host profile → channel profile)

## 2. Architecture Overview

```
┌─────────────────────────────────────────────────────────────────┐
│                         UI (PWA / Tauri)                        │
│   Vue 3 + xterm.js — served over HTTPS on the published port    │
│   Discord-style: host rail │ channel sidebar │ terminal panes   │
└──────────┬──────────────────────────────┬───────────────────────┘
           │ REST (/api/*)                │ WS (/ws)
           │ CRUD: hosts, sessions,       │ Realtime: INPUT, OUTPUT,
           │ channels, config, pair       │ ATTACH, DETACH, RESIZE,
           │                              │ SPAWN, WRITE_*, *_STATE
┌──────────▼──────────────────────────────▼───────────────────────┐
│                        Hub (Node.js daemon)                     │
│   Binds 127.0.0.1:<assigned port> — HTTPS + WSS server          │
│                                                                  │
│   ┌──────────┐ ┌──────────────┐ ┌────────────┐ ┌────────────┐  │
│   │ Client   │ │ Session      │ │ Cache      │ │ Config     │  │
│   │ Manager  │ │ Manager      │ │ Manager    │ │ Resolver   │  │
│   │          │ │              │ │            │ │            │  │
│   │ WS conns │ │ Local Agent  │ │ Snapshots  │ │ 4-layer    │  │
│   │ Auth     │ │ SSH → Agent  │ │ Tail spool │ │ cascade    │  │
│   │ WriteLock│ │ Reconnect    │ │ GC policy  │ │ deep merge │  │
│   └──────────┘ └──────────────┘ └────────────┘ └────────────┘  │
│                                                                  │
│   ┌───────────────────────────────────────────────────────────┐  │
│   │ Storage: meta.db (hosts, sessions, channels, tokens)      │  │
│   │          spool.db (output chunks, snapshots)              │  │
│   └───────────────────────────────────────────────────────────┘  │
└──────────┬──────────────────────────────────────────────────────┘
           │ Local: UDS / named pipe to a detached daemon ("lasterm-agent --daemon")
           │ Remote: SSH (ssh2) → "lasterm-agent --stdio", or a remote daemon's
           │   socket through a direct-streamlocal channel
           │ Transport: MessagePack framed over stdio, UDS or an SSH channel
           │
┌──────────▼──────────────────────────────────────────────────────┐
│                    Agent (Rust, local or remote)                 │
│   Universal PTY manager — same binary, same protocol            │
│                                                                  │
│   ┌──────────────┐ ┌────────────────┐ ┌──────────────────────┐  │
│   │ PTY Manager  │ │ Screen Model   │ │ Protocol Handler     │  │
│   │              │ │                │ │                      │  │
│   │ async-xpty   │ │ vt100 crate    │ │ MessagePack framed   │  │
│   │ spawn/resize │ │ headless       │ │ stdio or socket      │  │
│   │ N channels   │ │ serialize()    │ │ multiplexed channels │  │
│   └──────────────┘ └────────────────┘ └──────────────────────┘  │
└─────────────────────────────────────────────────────────────────┘
```

## 3. Component Details

### 3.1 Shared Package (`@lasterm/shared`)

TypeScript library used by hub, agent, and UI.

**Responsibilities:**
- Protocol message type definitions (TypeScript discriminated unions)
- MessagePack codec: encode/decode with Uint8Array support
- Frame encoder/decoder: 4-byte LE length prefix + MessagePack payload
- Config types (theme, keybindings, profile)
- Entity types (Host, Session, Channel, ChannelGroup)
- Constants (protocol version, default port, default config values)

### 3.2 Agent (`crates/lasterm-agent`)

Universal PTY manager. Runs locally (a detached daemon) or remotely (via SSH). Same binary, same protocol.

**Responsibilities:**
- Protocol handshake: HELLO with the protocol version, the agent's version, its capabilities, and the shells it found with its default one. It sends no visual hints.
- PTY lifecycle: spawn, resize, destroy (via `async-xpty`). On Unix a terminal's shell starts with every signal at its default disposition and an empty signal mask, whatever the agent inherited or ignores itself, such as `SIGPIPE` (#597), and its PTY has `IUTF8` set, so the line discipline erases characters rather than bytes (#601)
- Environment: the agent builds each terminal's environment from a cleared one, from `env_mode`, `env_unset` and `env` in SPAWN, and sets the terminal's identity (`TERM`, `COLORTERM`, `TERM_PROGRAM`); PROTOCOL.md § 3.2 and § 6 below
- Screen model: a `vt100` parser per channel in `headless.rs`, keeping 1000 lines of scrollback
- Snapshot: the visible screen, serialized when the hub asks, on ATTACH or SNAPSHOT_REQ. The hub decides when to ask: 3 s after a channel's last output, every 5 s while output or a resize keeps coming, and when its last client detaches (`snapshot-scheduler.ts`); a screen unchanged since the last snapshot is not asked for again. The hub keeps only the newest snapshot of each channel (STORAGE.md § 5.2).
- Channel multiplexing: N channels per agent process
- Output batching (`batch_loop` in `batch.rs`): a channel's reader reads its PTY 4 KiB at a time. Output collects per channel and goes out every 16 ms, or as soon as a channel holds 4 KiB, so one OUTPUT frame carries under 8 KiB, or under 8 KiB plus 64 KiB when it carries output that waited for the end of an escape sequence (`output_cut.rs`, #954): a read's bytes after the last point where xterm is between sequences and characters wait for a later read, up to 64 KiB. An event about a channel (exit, title, bell, notification, log) first flushes that channel's output, then goes out itself (#549). So does a snapshot reply, ATTACH_OK or SNAPSHOT_RES: the channel's reader renders it and puts it behind the output its screen holds, and it goes, uncharged, to the connection that asked, so no output it shows arrives after it (#931).
- Backpressure (`flow.rs`, #553): what a channel's reader takes from its PTY counts against the hub that owns the channel until that hub's current connection, or stdout in stdio mode, has written it. Once 1 MiB of a hub's output waits there, the readers of that hub's channels stop reading, and read again once it drains to 256 KiB. A program writing to such a terminal then blocks once the PTY's own buffer is full, as on a terminal nobody reads; nothing is dropped. So a hub that is connected but does not read, its event loop stalled or its SSH link stuck without dropping, holds back its own terminals, and the agent holds about 1 MiB for it, until it reads again, connects again or loses the connection. The count is per hub (#127): another hub's terminals run on. It follows the hub's current connection: one that ends or is replaced stops counting, even while its writer is still stuck on a socket nobody reads, so a hub that connects again starts afresh; what that writer holds, about 1 MiB, is freed when its socket fails. Only output counts and only PTY reads wait: INPUT, RESIZE, every request and every reply (HEARTBEAT_ACK, ATTACH_OK, SNAPSHOT_RES…) are acted on as they come, and a reply waits only behind the output queued before it, about 1 MiB at most. On Windows, ConPTY itself takes no input while its output is blocked: a line typed into a held-back terminal waits in its input queue (next item) and reaches its program once the hub reads again. The marks are constants; `flow.rs` gives their reasons (the hub reads in flowing mode, and over SSH ssh2's 2 MiB channel window already keeps the link full).
- Input (`input.rs`, #740): each channel has an input queue of its own, which a task of its own writes to the PTY, in order. A connection only queues an INPUT, so a terminal that takes no input holds up its own input and nothing else: other channels' INPUT, RESIZE, SPAWN, HEARTBEAT and every reply go on, in stdio mode as in a daemon. A terminal takes no input when its program does not read and the PTY's buffer is full, and on Windows while its output is held back (above); a program that does not read does not stop ConPTY, which keeps taking its input. The queue holds at most 1 MiB, sixteen of the largest INPUTs a hub sends (64 KiB, `MAX_INPUT_SIZE`), as much as the output the agent holds for a hub. An INPUT that would take it past that is dropped whole, and so is every INPUT to that channel after it, until the terminal has taken everything queued: the program reads whole INPUTs, in order, with one gap. The hub gets one `ERROR { code: INPUT_DROPPED, channel_id }` per gap, not one per INPUT (PROTOCOL.md § 3.4), and the windows showing that terminal say in it that what was typed was dropped because it is not taking input (PROTOCOL.md § 4.12, #767). Pausing the connection's reads when a queue is full was not chosen: it would hold up the other channels and the heartbeats, which is what the queue is for. On Windows, ConPTY's own writer thread also holds up to 64 writes of 4 KiB beyond the queue. Removing the channel (DESTROY, its exit, the daemon's shutdown) ends its writer, even in the middle of a write its terminal does not take, and frees its queue. The bound is a constant.
- Daemon mode (`run_daemon` in `daemon.rs`): a standalone process listening on a Unix socket, or a named pipe on Windows. HELLO and AUTH handshake, one connection per hub, channels kept apart by the hub that owns them (#127).
- Output while a hub is away (`away.rs`): the hub's own queue keeps each of its channels' newest output, up to 1 MiB per channel and 16 MiB for all of them. Past a channel's bound its oldest output goes; past the hub's, the oldest output of whichever channel holds the most. One busy terminal therefore never pushes out another's output, and a channel's last frame, its CHANNEL_EXIT once it ended, is always kept. Nothing is held back meanwhile: an away hub's terminals run on. The screen comes back through the snapshot of the next ATTACH, since the screen model has read everything; what was dropped is the output in between, which the hub's spool and a client's scrollback never receive. Details below.
- CLI: `lasterm-agent --stdio` (the default), `lasterm-agent --daemon [--socket <path>] [--idle-timeout <seconds>] [--log-files-kept <count>]`, `lasterm-agent --stop [--socket <path>]`, and `lasterm-agent --export-logs [--logs-dir=<folder>]`, which writes its log files on its output for a hub to download (PROTOCOL.md § 6); all take `--log-level` and `--format` (§ 6.2).
- Stop (`--stop`, `identity.rs`): it goes by the daemon's identity record for that socket, which the daemon publishes once it listens and removes when it exits cleanly. It prints one of these lines, and exits 0 for the first two only:
  - `stopped`: the recorded daemon was live and matched its record (pid, creation time, executable), and it is gone now; its record goes too. After the Windows deployer renames a running image aside, the executable may also be the recorded name with `.old-<16 hex>` appended in the same directory. On Unix it is asked to stop (SIGTERM) and tears its terminals down; on Windows it is terminated, which leaves the removal to the stopper.
  - `not running`: no record names a live process, and nothing listens on the endpoint. A record whose process the system says is gone (after a crash or a kill) is stale, and is removed, so a quit after one succeeds (#871).
  - `no record`: something listens on the endpoint, but no record names a live process: in practice a daemon between listening and publishing its record. Nothing is done.
  - `record does not match a live process`: the record is malformed, names another endpoint, or names a live process that is not the recorded one (a reused pid, another executable). Nothing is done and the record stays: only the system's word that the recorded process ended removes one.
  - `still running at the bound`: asked, and still there 10 s later.
- Daemon log: one file per UTC day with something logged, `logs/agent-daemon.YYYY-MM-DD.jsonl` in the state directory, never renamed. `--log-files-kept` (7 by default, 0 keeps all) says how many are kept; older ones are deleted when the daemon starts and when a new day's file starts (STORAGE.md § 12.1, #646).
- Detailed logging: while a hub asks for it, an agent writes `logs/agent-detail.*.jsonl` beside that log, 48 MB at most, without being restarted and whatever its `--log-level` (PROTOCOL.md § 3.23, STORAGE.md § 12.2, #1339).

**Process model (local — daemon):**
```
hub: connectOrLaunch(socketPath, config, binaryPath)
  → Connects to the socket; if that fails:
  → spawn detached "lasterm-agent --daemon --socket <path> --log-level <level> --format <format> --log-files-kept <count>"
  → Retries the connection every 100 ms, up to 5 s
  → Agent sends HELLO (with protocolVersion)
  → Hub sends AUTH { token, hub_key }: the key names the hub, the owner of what it spawns
  → On reconnect: Agent sends N x AGENT_CHANNEL_STATE (this hub's channels) + CHANNEL_STATE_END
  → Hub reconciles channel state (adopt alive, mark dead)
  → Normal operation (same framed MessagePack protocol as stdio)
```

The hub no longer runs a local agent on stdio. A local session always goes through the daemon; when none can be reached, the SPAWN fails.

The daemon serves several hubs at once, one connection each (#127). Every channel belongs to the hub whose connection spawned it, named by the `hub_key` of its AUTH. A connection that does not open with an AUTH carrying a key is refused: it gets an `ERROR` (`AUTH_REQUIRED`, or `AUTH_INVALID` for a refused token or an empty key) and is closed. A new connection displaces only the same hub's previous one, which is told `DISPLACED` and closed: that is how a connection a hub left half-open stops locking it out. A channel's output and events go to its owner's current connection, never to another hub's; while its owner has none, they wait in that owner's own queue (each channel's newest output, 1 MiB per channel and 16 MiB in all), which goes out as soon as the owner connects again, before anything it is answered. Another hub's channel answers every request as an unknown one does (PROTOCOL.md § 3.1b).

**Process model (remote):**
```
hub: ssh2.exec("lasterm-agent --stdio")
  → Agent starts, writes HELLO to stdout
  → Hub reads HELLO, sends SPAWN commands
  → Each SPAWN creates a PTY + a vt100 screen model
  → OUTPUT flows: PTY → vt100 model (for state) → framed stdout → SSH → Hub
  → INPUT flows: Hub → SSH → framed stdin → Agent → PTY
```

A host that keeps a daemon (`[ssh] remote_daemon`, or the host's own choice) runs `lasterm-agent --daemon` instead, and the hub reaches its socket through a `direct-streamlocal` SSH channel, or through a relay where the SSH server refuses that channel (below), so its terminals outlive the SSH connection (#79). The Add Host dialog preselects Yes, its other choices are No and "Follow the global setting"; the batch import stores one Yes/No checkbox, ticked by default, for every imported host; Duplicate copies the source host's answer; older hosts and API-created hosts without the field retain the global default.

New Dev remote daemons use `lasterm-dev/agent.sock` under the POSIX state directory or the Dev
named pipe on Windows, even while the release build is closed. Dev uses `.lt-dev/agent.sock` under
the same POSIX state directory if the usual Dev path exceeds the socket length limit. Dev can
resume older terminals on their original endpoint. Finish them before opening a new one on that
host in Dev.

On a direct Linux SSH route, Connect or Reconnect can recover a retained session after the hub
confirms that its daemon is absent. The hub checks the endpoint directly, consults the kernel socket
table and requires the verified Linux relay's start and absence markers with exit status 3. It starts a verified binary on a fresh
private socket and saves that endpoint for subsequent connections. After the new daemon completes
its inventory, the old terminal panels show their saved output and stay open. Opening a terminal
starts a new shell. An inconclusive probe or a temporary connection failure leaves the retained
session alone. Recovery requires the saved endpoint and its authenticated SSH account. Old
sessions without that association can resume a reachable daemon and keep their saved output if it
is unavailable. See [the SSH server notes](SSH_SERVER.md).

**A Windows host (#755).** Its daemon listens on the account's default named pipe, `\\.\pipe\lasterm-agent-<USERNAME>`, which no SSH channel carries: the hub reaches it through the relay alone (below), with no `--socket` on either side, both resolving the pipe by the same function, and reads no socket table. The relay finding nothing is the only thing that launches one: `lasterm-agent --daemon --detach --idle-timeout 1800 …`, run through the PowerShell launch the hub uses for every Windows command (#714). Win32-OpenSSH puts each session's processes in a job that kills them when the session ends; `--detach` starts the daemon again broken away from it (`CREATE_BREAKAWAY_FROM_JOB`, detached, the null device as stdio), says `lasterm-detach: started` on stderr, and exits. A job that forbids breaking away gives `lasterm-detach: breakaway-refused` and a plain line (exit 5): the connection then runs its agent on stdio, its terminals end with it, and the host's status carries that line as `remote_daemon_unavailable` (PROTOCOL.md § 4.7) while that connection lasts. Any other outcome, `failed <text>` or no marker whatever the exit status, fails the connection, naming `%LOCALAPPDATA%\lasterm\logs`. The daemon logs there and honours its idle timeout as on POSIX. Stop keeping and Replace send it STOP as on POSIX; where that cannot be sent, their out-of-band `lasterm-agent --stop` needs no state directory to resolve.

**A server that refuses socket forwarding (#765, #755).** Under `AllowStreamLocalForwarding no`, `DisableForwarding yes`, or `restrict` / `no-port-forwarding` on the key in `authorized_keys`, no `direct-streamlocal` channel reaches the daemon, however long the hub waits. The hub reaches it through a relay instead: it runs `lasterm-agent --attach --socket <socket> --wait <ms>` in an exec channel, which connects to the socket as the account, the socket's 0600 mode and 0700 directory admitting it, and copies bytes both ways. HELLO, AUTH and everything after cross it unchanged. The relay writes `lasterm-attach: start` on stderr, then, on a failure it decides, one of `nothing-listens`, `denied`, `busy` or `failed <text>`. Ordinary relay attachment uses those lines and skips what the account's shell prints before HELLO as for stdio (#749). OpenSSH refuses the channel with the answer it gives for a socket nobody listens on: CONNECT_FAILED, "open failed" (`server_request_direct_streamlocal` in `serverloop.c`). So after a failed open the hub asks the remote whether anything listens on the socket, from the kernel's table: a line of `/proc/net/unix` that ends with its path and carries the listening flag (`00010000`). The socket listening and the channel still failing is the server's refusal; the check comes first, then a last open, so a daemon still binding is not taken for one. A failure that refuses the channel type itself (ADMINISTRATIVELY_PROHIBITED, UNKNOWN_CHANNEL_TYPE) is a refusal from the first open: the relay comes next, before any launch.
- **The daemon.** Nothing is stopped and nothing is launched twice: the relay reaches the daemon already listening, or the one this connection launched, waiting for it to bind (`--wait`: the ready deadline, or what is left of it after the channel's polling). A daemon is launched only when nothing listens: the relay found nothing (the channel type refused outright, a host that cannot say, a remembered refusal), or the socket table showed the socket silent. A channel type refused outright goes to the relay first, and launches only on its nothing-listens.
- **The connection.** Its agent is reached through the relay, and its terminals outlive the connection as through the channel. The host's status carries `socket_forwarding_refused` (PROTOCOL.md § 4.7): a note in its tooltip, and one in its dialog that links to `docs/SSH_SERVER.md`. A relay that fails (the socket refusing the account, a busy endpoint, a binary without `--attach`, an exec refused) fails the connection with its reason. It never falls back to stdio, which would start new shells under the ids of terminals the daemon still holds.
- **An update with held terminals (#1297).** On a direct Linux SSH route, Connect or Reconnect can stage the hub's verified relay separately when the installed executable's digest differs. The hub checks the staged file against its reference SHA-256 and attaches to the recorded daemon with the same SSH peer. The installed agent stays in place. Terminals resume after protocol and inventory checks, and a terminal whose state is unconfirmed retains its saved output.
- **Remembered.** The hub keeps the refusal in memory per host, with the route it was seen on (address, account, port, key, jump, the host's own daemon answer), only once it was proven: the channel type refused outright, or the socket seen listening and the channel still failing. Until that route changes, a person's Connect or Reconnect from the host menu asks again, or the hub restarts, the next connection goes through the relay from the start. "Keep the agent left here and connect" (#701) storing Yes keeps a refusal its relay proved, under the host as stored.
- **A host that cannot say** (no `/proc/net/unix`, no `awk`) asks the relay before launching anything. A daemon it reaches is used, and nothing is remembered: a relay that answers proves a daemon runs, not why the channel failed. When the relay finds nothing, the daemon is launched and the channel polled as before, with one last relay at the deadline before the error.

**Where a remote daemon runs (#600).** Started by the hub's SSH `exec`, the daemon would live in that connection's logind session, `session-N.scope`. A host with `KillUserProcesses=yes`, or a `loginctl terminate-session`, ends that scope at logout, and every terminal the daemon holds with it. So the launch asks, in order: is there a `systemd-run`, is lingering on for this user (`loginctl show-user <uid> -p Linger`), and can this connection reach the user's manager (`systemctl --user show-environment`)? When all three say yes, `systemd-run --user --scope --collect --unit=lasterm-agent-<random>.scope` puts the daemon in a transient scope under `user@<uid>.service`, outside every login session. Otherwise, and when `systemd-run` refuses, the daemon is detached in the session as before (`setsid`, else `nohup`). A refusal starts nothing, so the fallback never makes a second daemon. The launch's last line says which (`lasterm-daemon-placement: scope <unit>` or `session <reason>`), and the hub's log repeats it in words.

- **A scope, not a service.** A scope holds the process the hub's `exec` started, so the daemon keeps the environment it had in the session, the one its terminals inherit, and its output still goes to `agent-daemon.log`. The one variable `systemd-run` adds, `INVOCATION_ID`, the launch removes. A service would get the user manager's environment instead (no `SSH_CONNECTION`, another `PATH`, possibly other `XDG_*` directories). A scope also ends when its last process does, not when the daemon does. A job started from a terminal with `nohup`, or a `tmux` server, outlives the daemon as it did in the session. A service would kill it (`KillMode=control-group`) or leave it in a dead unit (`KillMode=process`). When the daemon ends, on STOP, on `--stop`, on its idle timeout, or when the hub replaces it (#456), it tears its terminals down itself, as before; systemd kills nothing. Nor does the scope touch the binary: an upload beside a running daemon, renamed over it (#555), works the same.
- **A new name at every launch.** `systemd-run` refuses a unit name that is still loaded, and a scope stays loaded while anything in it runs: the previous daemon still tearing its terminals down after a replace, or a job someone left behind. Nothing finds the daemon by its unit. The hub, `--stop` and the identity record all go by the socket.
- **Only with linger.** Without it, the user manager stops at the user's last logout and takes the scope with it. The session scope, meanwhile, survives the logout wherever `KillUserProcesses=no`, the default Debian and its derivatives ship. So a host without linger keeps the daemon in the session: the scope is never worse than before, and neither is the fallback. On a host that ends a user's processes at logout, enable lingering there for the daemon to outlive it: `loginctl enable-linger <user>`.
- **No systemd, or no reach.** A host without systemd, a container, a systemd too old for `--collect` (before 236), or an SSH login without a logind session (no `XDG_RUNTIME_DIR`) takes the fallback.
- **Seeing where it is.** `cat /proc/<daemon pid>/cgroup` names `user@<uid>.service/app.slice/lasterm-agent-….scope` or a `session-N.scope`; `systemctl --user list-units 'lasterm-agent-*'` lists the scopes. A daemon already running keeps the placement it was started with until it ends.

The protocol is identical in all modes. Only the transport differs (stdio pipe, UDS, or SSH channel).

**Screen model:** the `vt100` crate parses the PTY stream into a screen the agent can
serialize on demand, so a reconnecting client is handed a terminal already in the right
state. This is what replaced the planned headless-xterm-plus-DOM-polyfill approach: the
spike that section described was overtaken by rewriting the agent in Rust, where no DOM
shim is needed at all.

**Agent installation:**
- The hub fetches the agent from GitHub Releases, version-matched to itself, and deploys
  it over SFTP; see §3.5. No npm package is involved, and nothing needs Node on the
  remote host — the agent is a static Rust binary.
- The hub runs `lasterm-agent --stdio` over SSH once the binary is in place, or `--daemon` for a host that keeps one.
  On a Windows host, which runs a command through cmd.exe or through PowerShell when its OpenSSH
  `DefaultShell` says so, the hub sends one command that both run the same way (#714): a PowerShell
  `-EncodedCommand` script that receives the agent's path and arguments as Base64 and starts it with
  `Process.Start`, without redirection. The agent inherits the channel's stdin and stdout, so no
  frame passes through PowerShell, which would re-encode native output it read. PowerShell starts in
  about a second, so a Windows agent has 15 s to say HELLO instead of 5. Either bound is extended by
  what the shell's start-up costs on that connection (#749): the account's profile loads before every
  command under a PowerShell `DefaultShell`, since sshd passes no `-NoProfile`. What the shell prints
  before the agent starts is skipped (§3.5, "What a PowerShell profile may do").
- If no build exists for the remote's OS and architecture, the fetch fails with a named
  target rather than deploying something that cannot run.

### 3.3 Hub (`@lasterm/hub`)

Local daemon, single process, binds to 127.0.0.1.

**Remote access (off by default, #96):** turned on in Settings › Devices, or with `[access]` in `config.toml` (CONFIG_REFERENCE.md), a second listener serves the same application in plain HTTP on `127.0.0.1` and a fixed port, for what a private network or a proxy of this computer sends it. A request belongs to the listener whose socket it came by, which decides what it may do (SECURITY.md § 2.4). `RemoteAccess` (`remote-access.ts`) opens and closes it while the hub runs; whatever goes wrong with it leaves the first listener alone.

**Responsibilities:**

**HTTPS Server (one port, OS-assigned by default, configurable):**
- REST API: CRUD for hosts, sessions, channels, launch profiles, config
- WebSocket upgrade on `/ws` path
- Static file serving for UI (production build). A file missing under `/assets/` is a 404, never the SPA's `index.html`; cache headers in § 3.4, "Installable PWA"
- Health endpoint (`GET /api/health`)
- Port resolution: CLI flag or `LASTERM_PORT` supplies an explicit override; otherwise the OS assigns a free port and the hub writes it to `runtime.json`.
- The certificate is the operator's configured pair, or one this hub generates for itself. In the generated case both the **key** and the leaf over it are created once and kept, in `hub-tls-key.pem` and `hub-tls-generated-cert.pem`; a restart serves the same bytes. A new leaf is signed only when the stored one cannot serve — absent, unreadable, for another key, expired or within seven days of it, dated in the future after a clock moved back, or failing the profile a generated leaf must have. That is decided at startup and not re-evaluated while the hub runs, so a hub up longer than its leaf's remaining validity serves an expired certificate until restarted (#193). Clients pin the recorded SPKI, which is the key's, so a reissue costs them nothing; a browser that accepted the certificate is asked again only when one happens.

**Session Manager:**
- Local sessions: connect to the agent daemon via UDS or named pipe (`connectOrLaunch`), launching it if none answers. There is no stdio fallback: when no daemon can be reached, the SPAWN fails (§ 3.2)
- Remote sessions: open SSH via ssh2, then launch the agent on stdio, or reach a remote daemon's socket (§ 3.2)
- Hub never spawns PTYs directly — agent is the universal PTY manager
- `LastermAgent` (`lasterm-agent.ts`): hub-side class extending `AgentConnection`, `connectLocal(socketPath)` factory, `waitForChannelState()` for reconnect reconciliation
- `connectOrLaunch` (`agent-launcher.ts`): connects to the socket, spawns a detached daemon if that fails, then retries the connection until it is accepted. Every connection is checked before anything is sent on it (`local-agent-endpoint.ts`, SECURITY.md § 3.5), and a refused endpoint is not replaced by a launch
- Session state machine: STARTING → ACTIVE ↔ DISCONNECTED → CLOSED, with DETACHED branch
- Reconnect (remote): exponential backoff (1s, 2s, 4s, ... 30s max, 5min total timeout)
- Connect, Reconnect and Disconnect a remote host on its user's request, and hold back from reconnecting one its user disconnected (§ 5.5b)
- Reconnect (local): connect to the daemon again, launching a new one if none answers
- An agent older than the hub (semver), local or a remote daemon, is replaced once this hub holds none of its terminals there (#805, `agent-retirement.ts`): when the hub reaches it holding none, when its last terminal of this hub ends (exit, kill, its session closed), and before a terminal starts on it. The hub asks it to stop without `force` (PROTOCOL.md § 3.17), so one where other hubs hold terminals refuses and is kept, and asks again only at the next of those moments. Nothing new starts on the host meanwhile: a SPAWN or a restart waits, and lands on the agent that replaces it. On the local host the agent beside the hub is started at once; a remote one gets the current agent with its next connection, which deploys it. An agent as new as the hub, or newer, is never stopped: two hubs of different versions can share the local daemon (#127). Nor is one on stdio, which every connection replaces, nor anything while the hub quits. Nor, until the hub restarts, one of a version it already stopped on that host: what took its place was no newer, a binary beside a development hub built from an older tree, or the older hub sharing the pipe starting its own again, and stopping it would only start it once more
- Channel multiplexing: multiple PTYs per agent connection

**Client Manager:**
- Track connected WS clients
- Auth: verify token on WS connect and REST requests
- Fanout: OUTPUT from one channel → all attached clients
- Write-lock: track who holds write per channel, handle claim/release/force

**Host Files** (`packages/hub/src/files/`, #832):
- Lists, stats and creates folders on the host a terminal runs on, for the files panel (#836) and
  the uploads (#833); routes and errors in PROTOCOL.md § 6, Host Files
- Listings and stats go to the host's agent first (`FILES_LIST`, `FILES_STAT`, PROTOCOL.md § 3.22,
  `agent-files.ts`, #1201) when it is connected and says `files`: it gives each entry its mode or
  Windows attributes, its owner and its group. Its verdicts (missing, not a folder, refused) settle
  the request; anything else, or no whole answer within 15 s for all of one listing's agent
  requests, falls back to the three ways below, which also serve the home, the free space, a new
  folder, the environment, uploads and downloads, and read no owner, group or attributes
- One interface (`FileBackend`), three ways to the files, chosen per host: the hub's own file system
  for the local host, as the hub's OS user, which runs the local agent's terminals; SFTP over the
  hub's SSH connection to a remote host that offers it; SSH commands over exec channels (a `sh`
  script, or an encoded PowerShell) where it does not (#722, #723), or where SFTP failed without a
  verdict. An answer that settles a request (missing, not a folder, exists, refused) is not asked
  again the other way; when both fail, the error says what each said
- SFTP: one session per SSH connection, shared, closed after 60 s unused; a lost connection fails
  the requests on it with `HOST_NOT_CONNECTED`
- Paths are absolute and literal, in one form per host style (`host-paths.ts`): POSIX, or Windows
  drive-absolute and UNC, `C:/x` and `/C:/x` read as `C:\x`, `///server/share` as `\\server\share`,
  `/` the drives; `%NAME%` text is refused (#711). Over SFTP a UNC path goes as `//server/share`,
  the only form Win32-OpenSSH 9.5 reads as a share (`sftpPathOf`)
- The SFTP and exec helpers it shares with the agent deployment (§ 3.5) live in
  `session/ssh-file-transport.ts`: the SFTP session and its requests, the mkdir walk (POSIX,
  drive-absolute and UNC parents), a command fed on its stdin, the Windows reply marker and Base64
  path handling
- A new folder is a write: only the window holding the terminal's write lock, named by the request
  (`X-Lasterm-Client-Id`) and checked against the request's own token
- The folder a panel opens at, a listing asked without a path (#836): the terminal's host's
  `transfer_fallback_dir`, its `${VAR}` expanded as the agent expands a `cwd` (`expand-vars.ts`):
  from the variables the terminal's SPAWN carries, then from the account's environment on the host,
  read over SSH commands (SFTP has none) or from the hub's own for the local host. Else, or when it
  cannot be opened, the home, and the answer says which (`start`) and why (`fallback_problem`,
  and `fallback_error` for a client to say it in its own language)
- Logs nothing: a path, a name or a variable is the user's, at any level, and a listing is a routine
  request

**Downloads** (`api/file-content.ts`, the backends' reading side in `files/*-read.ts`, #840):
- Serves one regular file of a terminal's host, by its terminal or by its host, to any
  authenticated client, a reader included, with one range and an ETag of its size and time; routes
  in PROTOCOL.md § 6, Downloads. A link is refused, not followed
- Never delivers whole a file seen to change while it is read: a second look before the last 64 KiB
- A browser's ordinary download reaches the route through a one-use, 60 s ticket made through the
  bearer; the desktop writes the bytes itself (Downloads to the desktop, below)
- Gives a browser several files and folders as one ZIP (`api/file-archive.ts`,
  `transfers/archive.ts`), through a ticket that holds the exact plan. It is read as it is sent and
  never kept on the hub; a file that fails is left out and listed in it, and a lost host cuts the
  connection rather than end a short archive. The files panel asks for one in a browser, whose own
  download manager receives it
- Lists everything a folder holds (`files/tree.ts`), for a client that downloads it file by file: read
  as the files are, never through the agent; what cannot be read is said, never left out
- A download with an open response holds its host's connection, as an upload does; its responses
  count once (`X-Lasterm-Download`), and the hub does not let go of the host by itself until 20 s
  after the last (`session/download-holds.ts`)

**Uploads** (`packages/hub/src/transfers/`, the backends' writing side in `files/*-upload.ts`, #833):
- Sends files to the host a terminal runs on: started, answered, retried and cancelled over the
  WebSocket (`TRANSFER_*`, PROTOCOL.md § 4.19), the bytes over REST one chunk at a time
  (`PUT /api/transfers/:id/items/:item`), so that terminal output never waits behind them
- An upload is bound to its host and destination folder from its start, and outlives its terminal.
  Folders are items, created from the destination down before what is in them; the whole tree's
  names are checked first (Windows names and path lengths included), so nothing is half sent for a
  name found later
- Never overwrites: each file goes to a hidden temporary created exclusively, then is placed without
  replacing (`hardlink@openssh.com` or the plain SFTP rename, `ln`, `[IO.File]::Move`, `fs.link`);
  only a Replace asked for replaces. A name taken meanwhile is a late conflict. An existing folder
  is merged into
- Conflicts are answered per file, per folder or for the whole upload; a placed file is never sent
  again; a file whose window left or whose connection ended resumes from its acknowledged prefix
- Over SSH commands, SHA-256 on both sides before a file is placed (`transfer_verify`)
- The write lock of the upload's own terminal decides who starts, joins, answers, retries and
  resumes, asked again once the host has answered; when the lock moves, a running file finishes and
  the folders of an accepted upload are made, while queued files and conflicts wait for it to come
  back. One window at a time has an upload, and one that disconnected
  gets none
- Running uploads hold their host's connection: the acquisition, the retirement of an outdated
  daemon (#805), and the gestures that close a connection, which ask first
  (`TRANSFERS_WOULD_STOP`)
- Kept in `meta.db` (`transfers`, `transfer_items`, STORAGE.md § 3.9, #860): state changes at once,
  each file's acknowledged prefix every 8 MiB or 2 s and when the hub quits. After a restart every
  upload that was moving is interrupted and listed in STATE_SYNC; only a window takes it up: the one
  that was sending it from a drop, still open, joins it by itself, its cancelled files left alone
  (#1462), a same drop joins it, or a `TRANSFER_RESUME` does, its hosts reached one at a time through
  the interactive Connect, each temporary cut to what its host acknowledged, a missing or short one started again, a placed
  file never sent again. A cancelled question leaves it resumable, saying why. One whose window is
  still open and whose link merely dropped resumes when the hub reconnects the host, once that
  window may type
- A hub that stops (quit, stop, a signal) gives what it serves a second to finish, then ends it: a
  chunk whose body is still arriving, a WebSocket whose client does not answer the close (#872).
  Each window's uploads stop interrupted, their acknowledged prefix kept, and the hub exits at once
- `TRANSFER_DISCARD` and a 7-day expiry remove what an upload left on its host, at once or at the
  host's next connection; an upload's start sweeps the folders it lists of temporaries no record
  knows, older than 8 days. Logs no path and no name, and nothing per chunk at INFO

**Cache Manager:**
- Write-through: every OUTPUT chunk → spool.db
- Periodic snapshots: store serialized screen state
- Cache index: track last snapshot + last seq per channel
- GC: enforce retention policy (max age, max size per channel)
- Offline view: serve cached snapshot + tail when agent unreachable

**Config Resolver:**
- Layer 1: built-in defaults (code)
- Layer 2: `config.toml` in the config dir (user file — see § 7 for platform paths)
- Layer 3: host.profile_json (meta.db)
- Layer 3.5: agent visual_hints (from HELLO, if trust policy allows); empty today, § 4.4
- Layer 4: channel.profile_json (meta.db)
- Resolution: deep merge in order, last wins

**CLI** (`cli.ts`; the single executable, `lasterm-hub`, takes the same commands):
- `lasterm start [--port N] [--daemon] [--open]` — start the hub, in the foreground or as a daemon
- `lasterm stop` — stop the hub alone; the local agent keeps its terminals for the next hub
- `lasterm quit` — stop the local agent, and its terminals, then the hub
- `lasterm status [--json]` — show the hub's status
- `lasterm host add|list|remove` — manage hosts. There is no `host test`: a connection test asks for credentials, which a CLI cannot (TEST_CONNECT, PROTOCOL.md § 4.11)
- `lasterm agent fetch|status|import` — the agent binary cache (§ 3.5)
- `lasterm session list [--all] [--json]` — list the sessions that are not closed; `--all` adds the closed ones the hub still keeps (STORAGE.md § 3.3)
- `lasterm pair [--code XXXXXXXX]` — generate a pairing code, or verify one
- `lasterm config edit` — open config.toml in $EDITOR

**Who may end a hub (#142).** A client that ends things (quit, stop) acts on the hub it **owns**, the one it launched, and never on a hub it only connected to, which is not its to end.
- **Enforced by the hub:** `/api/quit` and `/api/shutdown` require a loopback connection that did not come through the remote access, and the owner token from `runtime.json`. Only a process of the hub's OS user, on the hub's machine, can read that file: the desktop that launched the hub, or `lasterm quit` / `lasterm stop`.
- **Paired clients** (a browser, or a remote client) authenticate with a token that can drive the hub but never end it.
- **The desktop's hub** also ends with the desktop, through `--exit-with-stdin` (#188).
- **Once a client can drive a hub it did not launch (#193):** its close gesture for that hub is **Disconnect**, which ends nothing on the hub. **Quit** stays for the hub it owns, and the close dialog names which of the two applies.

**The desktop leaves once its hub took the quit (#872).** Its hub exiting, whatever the code, ends
the quit at once; a teardown it cannot confirm is said in a dialog, then the app leaves; a quit
gesture after the hub died leaves without asking it. Once leaving is decided, the process ends
within 5 s even when the window's main thread, which carries out the exit and shows the dialogs,
no longer runs: a dialog is shown only after that thread answered.

**A machine's logs on the desktop (#1339).** "Download" in Settings › Logs calls
`pick_download_target`, the native save dialog, then `download_hub_file_to`, which streams the hub's
bytes over the pinned connection (no total time limit, 60 s without a byte ends it) into a partial,
`.<name>.<16 hex>.lasterm-download`, created exclusively beside the target. The answer may come
without a length, and is placed only once it ended normally: over the target only when the dialog
asked about replacing it and the target is still the file it was then, otherwise without replacing (a
hard link, or an exclusive copy where hard links are unsupported); a name taken meanwhile keeps the
partial and says so. The page hears `download-progress` and `download-ended`, never the bytes. A
cancel ends a wait for the hub within a moment; a write to the disk under way finishes first, and once
the file is being placed, it can no longer be cancelled. It is not recorded: a quit or crash leaves
its partial beside the target.

**Downloads from the files panel (#840).** A browser hands one file to its own download manager, by the
content route's ticketed URL; several files, or folders, come to it as one ZIP, whose name and content
the card below shows first (`utils/host-archive.ts`). In the desktop app, files and folders go through
the shell's engine (below), and the panel shows them in Transfers with the uploads
(`stores/downloads.ts`):
- **One file** asks where with the system's save dialog, and starts.
- **Anything else** shows a card first (`DownloadCard.vue`). The page reads each folder chosen with the
  tree route, through the shell's `read_host_tree`: unlike the page's other requests, which end
  after 25 s, it may take a day, since the hub answers once the whole folder is read;
  `cancel_host_tree`, or a new document in the window, ends it. The card then says what the download
  holds, what is left out (links, what could not be read) and which names Windows refuses, with the
  ones they take; asks what to do with names already there; and starts.
- **A download outlives its terminal's pane.** Its row stays in Transfers, under the terminal it was
  started from.
- **"Show in folder"** (`reveal_download`) opens the destination. On Windows, for a file
  downloaded alone, it selects the file found there under its name, if any. The path comes from the engine's record.

**The desktop's download engine (#840, decisions.md DOWNLOADS-DESKTOP).** The shell
(`src-tauri/src/download_engine.rs`) runs a whole plan of files and folders by itself. The page gives
the plan and orders, and shows what the shell says.
- **The page's side.** `download_destination` or `pick_download_folder` gives a folder as an opaque
  id and a text to show, `count_download` says what the plan would meet there, `start_host_download`
  starts, and `order_download` pauses, resumes, retries, cancels, answers, dismisses or discards.
  `pick_download_file` is the save dialog of one file. A page that starts asks `downloads_state` for
  everything; each `downloads-changed` event after it carries what changed. Both have a `rev`, and
  one that is not above the last is already shown (`stores/downloads.ts`). The page names a host's
  paths, never a local one.
- **Running.** At most `[transfer] max_concurrent` files at once over every download (2 until the page
  gives the setting), given to the downloads in the order they started. Pause lets the files under
  way finish; Pause now stops them, and keeps their bytes.
- **Continuing.** A file goes on after the last byte recorded, with `Range` and `If-Range`, or starts
  from zero under 64 KiB. While the hub or the host is out of reach, the download waits and tries
  again every 5 s. Three answers in a row that bring no new byte fail the file. One that changed on
  the host fails too, unless the person clicked Resume or Retry: then it starts again once.
- **Placing.** Each file is written to a partial, then takes its name in one step that refuses a taken
  name, or a hard link where the file system has no such step. Replace covers only the very file that
  was counted or shown, by its id, size and time; any other one is asked about. Nothing is written
  through a link below the destination.
- **The record.** Each download has a file in the desktop's data folder: its plan, then a line for
  each order and each step on the disk, written before it is done, and one for what a step came to.
  After a crash or a quit the download comes back
  interrupted, and goes on at Resume. A paused or interrupted one is discarded, with its partials,
  `keep_unfinished_downloads_days` after its last byte or order, once the page gave that setting;
  not while its folder is out of reach.

**Quitting the desktop while uploads run (#837, decisions.md UPLOADS-DESKTOP).** The page tells the
shell, on every change, the uploads this window sends: `set_uploads_in_progress({ seq, inProgress,
waiting, failed, percent })`, an async command (#824); `seq` counts up from 1 per document, and a
report not above the last is dropped. While none is in progress, nothing below acts.
- **Every quit asks**: the tray's Quit, Quit completely (from the close question or under that close
  preference), and the restart a window background asks for. The window comes back if it was in the
  tray, and a native question says "2 uploads in progress": **Quit and resume later** (the default:
  quit now), **Quit when finished**, **Cancel**; for the restart, "Restart and resume later" and
  "Restart when finished". Under "Keep running in tray", closing hides the window and asks nothing.
- **Quit when finished** hides the window (minimises it without a tray) and quits once the page
  reports none in progress; failed uploads hold nothing. An upload waiting for a conflict answer
  holds the quit, and each one that starts waiting while the window is hidden brings one native
  notice, "Show Lasterm / Later". The tray menu's **Cancel quit when finished**, shown only then, or
  the page's `cancel_quit_when_finished` cancels it; showing the window does not, the page there says
  "Lasterm will quit when these uploads end · Cancel". `uploads-quit-pending` (`{ pending: null |
  "quit" | "restart" }`) tells the page, and every report answers the same. A restart when finished
  keeps its window on screen. A new document holds no uploads: its first report starts from zero,
  and a quit waiting on the last document's uploads goes ahead.
- **The tray says how they go**, in its tooltip and as its menu's first, disabled line (Linux shows
  no tray tooltips): "Lasterm — 2 uploads · 64 % · 1 failed", "Lasterm — 1 waiting for an answer",
  "Lasterm — quits when 2 uploads finish · 64 %", back to "Lasterm" when none runs. The text changes
  at most once a second and only when it differs, within Windows' 127 characters; the menu gains its
  lines only while there is something to say.
- **The engine's downloads count with the uploads**, in the question ("In progress: 2 uploads and 1
  download"), the tray and "Quit when finished". A paused or interrupted one does not count; one that
  waits for its host or for an answer is said to be waiting. The shell knows them itself: a new
  document does not end a quit that waits for them. When their record cannot be written, the question
  says that their last progress may be lost.
- **File access for a resume.** The shell answers WebView2's file-access permission request Allow for
  the app's own document only (`webview_permission_response`), and leaves every other kind and
  document to the webview's default, which for this one is a promise pending for ever.

### 3.4 Web Client (`@lasterm/web`)

Vue 3 SPA built with Vite. Served by hub in production, dev server in development.

**Layout — Discord-style 3-column:**

| Column | Width | Content |
|--------|-------|---------|
| Host rail | 1 to 5 columns (48px: one, Medium) | Host icons (auto-initial + color), status dots, settings, [+] add |
| Channel sidebar | ~200px | Channels grouped by user-defined categories, collapsible |
| Main area | Remaining | Tab bar + split terminal panes |

**Hiding the rail and the list (#1560).** A button left of the tabs, always in sight, hides both and
brings back what was shown; the arrow in the list's header folds the list alone. Each browser keeps
these two facts in its own `localStorage`, never in the hub's config, so a phone does not fold the
desktop's panels; only `sidebar_width` is the hub's.

| Window | Docked | Floating |
|--------|--------|----------|
| Wide | The rail, and the list unless folded, each in its column | A folded list, over the panes, while a host chosen in the rail is looked at; its pin docks it again |
| Compact: under 600 px wide, or a phone whichever way it is held | Nothing | Both, over a veil, once the button is pressed; controls are at least 44 px |

What floats starts below the tab bar and resizes no terminal. It closes when it has shown a terminal,
on a press beside it and on Esc. While the list is not shown, a dot on the button says that a terminal
not on screen has new activity or rang its bell.

**Components:**
- `HostRail` — host badges in one column, or a grid once its edge is dragged wider; click to select, right-click for settings
- `ChannelSidebar` — channels for selected host, grouped, drag-reorder
- `TabBar` — open channels as tabs, [+] new, × close, right-click context menu. Defaults are Ctrl+Shift+T for a new tab, Ctrl+Tab and Ctrl+Shift+Tab for the next and previous tab, and Ctrl+Alt+1..9 for tab N (9: the last)
- `TerminalPane` — xterm.js instance, fit addon, badge overlay
- `PaneSplitter` — horizontal/vertical split, drag resize. By default, Alt+Shift+= splits the focused pane right, Alt+Shift+- down, Alt+arrows move the focus, Alt+Shift+arrows move the nearest divider, and Ctrl+Shift+W closes the focused pane (the tab with its last one)
- `CommandPalette` — Ctrl+Shift+P (Cmd+Shift+P) by default, fuzzy search hosts/channels/actions
- `HostModal` — add or edit a host: connection, jump host, whether it keeps an agent running, auth, shell, elevation, icon, color
- `SettingsPanel` — settings at global, host and terminal scope (terminal, environment, appearance, keybindings, agents…)
- `ShortcutsOverlay` — Ctrl+/ by default, every active shortcut and the keys inside each area, with a search field
- `KeyHintStrip` — one line naming the keys that work where the keyboard is: at the bottom of Settings, and under the rail and the list
- `FilesPanel` — the files of the focused terminal's host, beside the panes, and the window's transfers below them (#836; below)
- `TitleBar` — the UI's version and build; the window controls in the desktop app

**Keyboard shortcuts:** Default chords follow Windows Terminal and are held in a shared table keyed
by action ID (`packages/shared/src/shortcuts.ts`, decisions.md APP-SHORTCUTS). The window resolves
the active shortcuts from the confirmed hub map. The terminal key handler honors the same event
routing, and the palette and Settings › Keybindings show the active map. See
[`[keybindings]`](CONFIG_REFERENCE.md#keybindings) for editing and live synchronization. With the
defaults, a shell keeps its Ctrl+K, Ctrl+T, Ctrl+W, Ctrl+- and Ctrl+\, and moves
by word on Ctrl+←/→: Alt+arrows move between panes (decisions.md KEYBOARD-NAV). The split and tab
number chords are matched on the physical key (`ev.code`), so they are the same keys on every layout,
and no application chord matches during composition or while AltGr is held, which types `#`, `@` or
`{` on AZERTY. By default Ctrl+F6 and Ctrl+Shift+F6 move the keyboard between the host rail, the terminal list, the tab bar and the focused
pane from anywhere; F6 and Shift+F6 do the same outside a terminal, and in one reach its program
(htop's sort, Midnight Commander's move). Within each zone the arrow keys move between its items, and
Esc goes back to the pane. Ctrl+, opens and closes Settings by default, whose menu, detail and scope tabs work the
same way from the keyboard (decisions.md KEYBOARD-NAV). A quiet strip names the keys that work where
the keyboard is — at the bottom of Settings, and under the rail and the list while the keyboard is in
the rail, the list or the tab bar, never over a terminal — from the focused control's role and, for
the app's actions, from the table; it shows for the keyboard only, is hidden from screen readers, and
Settings › Appearance turns it off (`[keyboard] key_hints`). Ctrl+/ opens by default an overlay listing every
shortcut of the table and the keys inside each area, from the same source, with a search field; the
palette's Keyboard Shortcuts row and Settings › Keybindings open it too (decisions.md KEYBOARD-NAV).
The Files Panel shortcut is `files.toggle`, Ctrl+Shift+E by default. Ctrl+Shift+B, `panels.toggle`, does
what the button of the rail and the list does.

**Files panel (#836, part of #721).**
- **Place.** One per window, below the tab bar beside the panes, on `[transfer] panel_side` (right by
  default), `[layout] transfer_panel_width` wide (at least 240 px and at most half of the area the panes and
  the panel share, its edge dragged or moved with the arrows when focused, a double click back to 300;
  a saved width over that half shows clamped and is kept). A button in its header fills the tab with it,
  over the panes, which keep their size and run on; the button, or Esc, brings the panes back; the state
  is per window and not saved. Docked, it narrows every pane of the tab, so the window
  that writes those terminals resizes them (#831). It floats over the right of the pane area, below the
  pane header, on an opaque ground and resizing nothing, when docking would leave the panes less than
  480 px; it is a sheet over the terminal area below a 560 px window (`filesPanelForm`).
- **The list's columns (#1209).** A `grid` with a header row: Name (the room left), then Size, Modified,
  Mode and Owner, each header a button that sorts (ascending, then descending, folders first, entries
  without a value last; the order is per window and not saved) with `aria-sort`. The edge on the left of a
  column's header is a focusable `separator`: dragged, or moved with Left, Right, Shift, Home and End,
  it sets the column's width (40 to 400 px, `[layout] files_*_width`, and never more than keeps the column shown); a context menu on the headers
  chooses the columns (`[layout] files_columns`) and resets them. A column shows when chosen and the list is
  wide enough (Size from 200 px, Modified 260, Mode 400, Owner 480) and Name keeps 96 px, as long as the
  list is at least 138 px wide: the last columns drop first, and a column not shown says what it held in
  the row's tooltip. The sort orders the entries the listing holds: the hub keeps the first 5,000 by name.
- **The writer's panel, shared (#838).** The panel is a window-level change to a terminal, as its size
  is (#831), and the window that writes the terminal decides it:
  - **The writer's own panel always docks**, and in the writer's window narrows every pane of the
    tab, so the other terminals it writes there get their new size from that window, and their
    readers draw at it: the accepted consequence of the writer's gesture.
  - **The hub keeps it.** The writer's window tells the hub, per terminal it writes, whether its panel
    is open and attached there (FILES_PANEL, PROTOCOL.md § 4.20): moving the panel from A to B closes
    it on A and opens it on B. The hub takes it from the write lock's holder only, tells every client
    attached, and gives it in ATTACH_OK and STATE_SYNC. When the lock moves, the new writer's window
    says its own; while nobody holds it, the last state stands.
  - **A reader's choice is its own**, per terminal, kept in its browser (`lasterm:files:reader-choices`)
    and never sent: *none* (the default) follows the writer's panel, opening and closing with it,
    **floating over that terminal's pane**, below its header, on an opaque ground, so that it resizes
    nothing; *closed* stays closed whatever the writer does, until this reader opens it again; *open*
    is the reader's own, **docked**, whatever the writer does. Closing sets *closed*; opening sets
    *none* while the writer's is open and *open* while it is closed; the floating panel's header says
    "Writer's panel" and offers **Dock here**, which sets *open* (`readerChoiceAfter`,
    `panelShowing`). The writer's gestures change no reader's choice.
  - So a reader whose tab shows A split with D, which it writes, resizes nothing when the writer of A
    opens its panel there: the panel floats over A. A docked reader panel narrows that reader's panes
    only, and resizes only the terminals that reader writes.
  - **A reader becoming the writer** shares its panel as it shows: shown, it stays and docks; not
    shown, it says it closed. A lock the window gets back after a reconnect, or gets on attaching
    before anyone else held it, leaves its own panel as its user left it.
- **Attachment.** It shows the terminal whose pane has the focus, and follows the focus; a pin keeps
  it on one terminal while a tab shows it, with "Show terminal" when that tab is not the one shown.
  An empty pane, or no tab: "No terminal". The attached pane's folder button shows pressed
  (`aria-pressed`, `aria-controls`).
- **Entry points.** The folder button in each pane header, left of the write-lock indicator (it
  toggles); the Files Panel shortcut (Ctrl+Shift+E by default) focuses it on open and returns focus
  to the pane when closing it; the palette's "Files: Show panel";
  the pane menu's "Files"; files dragged into the window, under `[transfer] open_on_drag` (on by
  default), so that its folders are there to drop on. A file dragged over a terminal is upload's (below).
- **Two parts.** **Files** on top, the attached host's: its badge and name in the header, its banner,
  border on the outer edges and tint over the list (`useVisualProfile`). **Transfers** below, the
  window's and neutral, "Transfers · all hosts", its uploads grouped by host › terminal with the focused
  terminal's group first (`groupUploads`, below). A horizontal separator
  splits them (arrows when focused, a double click back to 30 %, Transfers at most 70 %), and
  Transfers folds to its header line, which still counts what runs and fails. A retarget to a pane on
  another host changes the Files part's host and colours, rings its header for 600 ms (not under
  `prefers-reduced-motion`) and is announced once ("Files on AD").
- **Following.** The panel shows the terminal's live directory (#834: CWD_CHANGE, and `cwd` in
  ATTACH_OK and STATE_SYNC, read when the hub sends them) while `transfer_follow_cwd` says to follow.
  Any move in the panel pauses it, and the status line then reads "Terminal is in `<dir>` · Go there";
  the Following toggle (`aria-pressed`) or Go there resumes it. With no directory known, the panel asks
  the hub for the folder it opens at, the host's `transfer_fallback_dir` expanded there, else the home
  (§ 3.3, Host Files), and says why it cannot follow (an agent that does not report it, PowerShell,
  a nested session on another host) and where it opened.
- **Browsing.** A path bar (Up, the folders to this one, F2 or Ctrl+L to edit it as text, Refresh);
  one too narrow for the path shows whole folders, the one listed always, with an ellipsis when it
  alone is too long, and "…" opens a menu of those it leaves out;
  a virtualized list of up to 5,000 entries, folders first, with one roving tabindex (arrows, Home,
  End, Page Up/Down, type-ahead, Enter opens a folder, Backspace goes up), hidden files as
  `[transfer] show_hidden` says, and New folder for the window holding the write lock only: a reader
  sees why, in words, and a Request write. A host that is not connected says so, with Connect.
  What an upload the window follows places in the folder, by the path it is shown under, shows by
  itself: at most one listing every 3 s while something moves, then one at the end if something was
  placed since the last. The selection and the row stay as long as their entries are listed, and the
  scroll. The keyboard follows into a folder opened from the list or by its path: on its first row,
  or on the note of an empty one, where Backspace goes up.
- **Options**, the Files part's last row: the attached host's file transfer settings as they hold for
  its terminal, collapsed to one line ("Options · Ask if a file exists · Following · Verify", Verify
  only on a host without SFTP), expanded to one row per value with where it comes from (everywhere,
  the host, this terminal). A change of a per-host value writes nothing until a scope is chosen
  ("Keep … for: Cancel · Everywhere · <host>", Esc puts the control back), says first which nearer
  override the write drops, and writes through `planProfileWrite`. `show_hidden` and `open_on_drag`
  are global and apply at once. "All file transfer settings…" opens Settings › File transfer at the
  host's scope (`settingsStore.openAt`). Changes made elsewhere arrive through CONFIG_CHANGED.
- **Looks.** The docked panel's ground is a pane's, at the terminal list's opacity
  (`rgba(var(--nt-card-rgb), var(--nt-sidebar-alpha))`), so it follows that opacity under Mica, Acrylic, a
  see-through window or a wallpaper; floating or filling the tab, it is opaque. The question of an
  option's scope has the opaque ground of what floats over the window. The texts of its header, list, actions and options reach 4.5:1
  on an opaque ground, 3:1 when disabled, and their marks 3:1, in every bundled theme
  (`FilesList.contrast.browser.spec.ts`).
- **Keyboard and screen readers.** An `<aside>` landmark, "Files on <host>", with two regions, "Files"
  and "Transfers, all hosts"; a fifth F6 zone, `files`, after the pane on the right and before it on
  the left, in which F6 goes from Files to Transfers before leaving it; Esc in it goes back to the pane,
  unless a question there takes it (`data-own-escape`).
- **Kept in this browser** (`localStorage`, `stores/files-panel.ts`): its own panel open or not, the
  pin, per terminal whether it follows and the folder browsed, and a reader's choice (the last 100
  terminals each), Options expanded, the split, Transfers folded and its filter. What stays per
  window: width, pin, follow state, the folder browsed, the selection, Options expanded; only whether
  the writer's panel is open on a terminal is shared (above).

**Uploads (#837, part of #721).** The hub's side is PROTOCOL.md § 4.19. The window's uploads live in `stores/transfers.ts`, not in a pane, so
closing a pane or a tab, or the terminal ending, stops none of them.
- **Drop targets.** A terminal pane: its wrapper in `PaneLayout.vue` has a file branch beside its
  pane-move zones (`useUploadDrop`), which prevents `dragover` only for files it will take, prevents
  the `drop` of those it takes or refuses, and sets `dropEffect = "none"` for those it refuses: a reader (another window holds the write lock;
  "Request write" is offered where the drag was let go), an ended terminal, `transfer_drop = "off"`, and
  a terminal whose settings are not read yet.
  The panel's list (the folder shown) and a folder row (that folder) take files whatever
  `transfer_drop` says. Anything else (a pane moved, a link) is left to the page,
  where `utils/file-drop-guard.ts` refuses what nothing takes. While files are dragged over a terminal,
  an overlay over its terminal area, below the header and the banner, names the destination, host
  first ("Drop 3 items to upload to raspberrypi › /home/pi — this terminal's directory"), with a warning
  when a program is in the foreground or the terminal shows another host (#834). A terminal's
  destination is its directory as the hub last said it, else the folder its panel opens at, read when
  the drag comes over it and fixed once shown.
- **Pickers.** "Files…" and "Folder…" in the menu of the panel's "Upload" button (to the folder shown), the palette's
  "Files: Upload to this terminal's directory…" and the pane menu's "Upload files here…":
  `showOpenFilePicker({ multiple: true })` and `showDirectoryPicker()` where the browser has them, an
  `<input type=file>` (`webkitdirectory` for a folder) elsewhere (`utils/upload-pick.ts`).
- **Reading a drop** (`utils/upload-walk.ts`). Inside the drop event, each item is asked for its handle
  (`getAsFileSystemHandle()`) and its entry (`webkitGetAsEntry()`); the handles are awaited **within
  3 s**: a folder under `%LOCALAPPDATA%` can leave the promise pending for ever in WebView2. Past the
  bound, or without the API, the item goes on with its entry, and its row says "Can't be resumed after
  a restart: drop it again if it is interrupted". The walk goes through `values()` or
  `readEntries()` until it gives no more; every folder an item is in is an item, empty ones included;
  hidden files are counted; a folder that is the same as one above it is skipped as a link, one deeper
  than 32 levels too. It counts as it goes ("Counting… 12,300 files, 4.1 GB", with Cancel, once it takes
  over 400 ms) and stops past 100,000 files.
- **Before any byte moves.** A confirmation card, over the pane or in the panel, when
  `transfer_confirm_drop` is on, and whatever it says for an upload above 10,000 files or 10 GB (which
  it warns about) or one it refuses (over 100,000 files: "send an archive"). It states what will be sent
  ("photos/: 120 files (4 hidden), 4 folders (1 empty), 412 MB; 1 link skipped"), the host and the
  folder, with Upload, Choose folder…, Cancel, and "Don't ask again" for the host or everywhere, written
  through `planProfileWrite`. On a Windows host, every name it cannot hold, two names differing only by
  case, and paths over 259 characters are listed for the whole tree, with Skip those / Cancel; what the
  hub refuses at the start (`INVALID_NAMES`, `INSUFFICIENT_SPACE`, …) is said in the card the same way.
  Esc cancels, and the keyboard goes back to the terminal (or to the panel's list).
- **Sending** (`utils/upload-send.ts`). TRANSFER_START names the tree, `on_conflict` as the terminal's
  cascade resolves it. Each file the hub puts in `sending` is sent in 1 MiB chunks,
  `PUT /api/transfers/:id/items/:item?offset=`, from the offset the host holds (`acked`, or the one an
  `OFFSET_MISMATCH` gives); at most `[transfer] max_concurrent` at once from this window. A chunk that
  did not get through, or `ITEM_BUSY`, is sent again from the same offset up to five times (0.5 s to
  8 s apart), then the file is cancelled at the hub, so that it holds no place, and a Retry sends it
  again. The loop waits on the hub's answers, not on timers, so a hidden window keeps uploading. A
  window whose connection came back starts again the tree of each upload from a drop that had a file
  queued, sending or verifying, naming the upload (`rejoin`), which joins it and leaves its cancelled
  files alone (#1462); a re-drop after a reload
  joins too, and sends them (PROTOCOL.md § 4.19): the window asks the hub which upload the drop
  goes on with (`POST /api/transfers/would-join`), takes its folder, and says so in the card
  as long as the drop goes there. A window learns of an upload it does
  not send from its messages and from `GET /api/transfers?channel_id=` for each terminal it comes to
  show, and reads it whole (`GET /api/transfers/:id`).
- **Keeping handles** (`utils/upload-handles.ts`). The File System Access handles of a drop or a pick
  go to IndexedDB (`lasterm-transfers`): `uploads` keyed by the upload (host, terminal, destination,
  and its roots, one directory handle for a dropped folder), `items` keyed by `[upload, item]` (relative
  path, root, path under it, size and `lastModified` when sent). They go once everything is placed or
  skipped, the upload is dismissed or discarded, or, for one the hub no longer lists, 7 days after it
  started.
- **Resuming after a crash or a restart** (`utils/upload-resume.ts`, `InterruptedUploads.vue`). The
  interrupted uploads STATE_SYNC lists are offered above the groups, under "Interrupted uploads",
  with **Resume all**, **Not now** (the block folded into "4 interrupted uploads · kept until 12 Nov
  · Resume" until the next start) and **Discard all**, which asks first, and per upload its host,
  destination, what was placed, Resume and Discard. None of these resumes by itself; an upload this
  window joins again after a reconnection (Sending) is not among them, unless the hub refuses.
  Resume is the click: it calls
  `requestPermission({ mode: "read" })` on every kept root before anything is awaited, never deciding
  from `queryPermission`, and waits for the answer at most 15 s; refused or unanswered, the row says
  "Drop the files again to finish" (a re-drop joins the upload). Granted, every file not placed is
  read again and compared with the size and date the hub holds for it (the kept ones when the hub
  gives no date): one gone, or unreadable, is left out
  and said; one that changed waits for "Send again from the start" or "Skip". Then one
  TRANSFER_RESUME for all of them names those files (`files`), and the hub reaches their hosts one
  at a time, asking a passphrase or a host key in this window; a question cancelled leaves the row
  "Not resumed: AD needs its passphrase", with its Resume. Another device's upload says
  "Interrupted · resumable from the device paired from …", with Discard only; one whose files were
  not kept says "Can't be resumed after a restart: drop it again". Readers see the rows only. A
  resume, or a start again after a reconnection, refused because another window has write access
  says so on the row, and that the upload is kept, until this window may type into its terminal
  or that terminal ended; in a toast instead when the row is out of sight. A new upload refused for it
  says so on its card, until this window may type into the terminal it was dropped on (#1510).
- **The Transfers part, its rows.** Every row names its host. An upload this window sends, with files
  left and none on its way because another window has write access, says that it waits and goes on by
  itself, unless its host is not connected (#1510). One group per host, one sub-group per
  terminal when several sent there; the focused terminal's group first and expanded ("this terminal"),
  the others collapsed to one line in words ("AD · 1 failed", "raspberrypi · 2 running, 64 %",
  "local · 3 done"), a failure or a conflict in the warning style. While the pointer or the keyboard is
  in the list, nothing moves (`stableOrder`); a group expanded by hand stays so when the focus moves on.
  Filter "All" (default) or "This terminal", remembered in the browser. A group whose pane closed or
  whose terminal ended says so. Each upload: a bar, bytes and rate, its state in words ("117 of 120
  placed, 1 failed, 1 sending, 1 waiting"), Retry all failed and Cancel the rest; its tree on demand,
  each folder summing what it holds ("60 of 62, 1 failed") with Retry N failed and Cancel, each file
  with Retry or Cancel as its state allows, failures and conflicts first, a fully placed folder one line.
  A reader sees the rows without their actions. A toast says each failure, and a completion while the
  panel is closed, with Show; closing panes or a tab with uploads running says "2 uploads continue in
  Transfers · Show", once per gesture. Each pane header has a chip for its own terminal's uploads ("↑ 2 ·
  64 %", "⚠ 1 failed"), which opens the panel on that pane, its group expanded.
- **Conflicts.** A card in the upload's group, never a modal dialog: an existing folder summed up
  first ("photos/ already exists in assets: 7 of 120 files would conflict. The 113 others merge in.")
  with Skip, Keep both, Replace (those 7), and "Show the 7" to answer file by file; files on their own
  with the existing and the new size and date. "Apply to all in this upload" answers for the whole
  upload; "Always do this" saves the answer for the upload's own host or everywhere, Replace included,
  through `planProfileWrite`. A folder against a file takes Keep both or Skip only.
- **Leaving.** In a browser, a `beforeunload` handler while this window sends uploads
  (`utils/upload-unload.ts`), removed before the guarded reload of `utils/tauri-ipc-fallback.ts`
  (#823, `onGuardedReload`). In the desktop, the page reports what it sends to the shell instead
  (`utils/desktop-uploads.ts`, #863): `set_uploads_in_progress({ seq, inProgress, waiting,
  failed, percent })` on every change and at start, `seq` counting from 1 per document; the newest
  report's answer and the `uploads-quit-pending` event say whether a quit (or a restart) waits for these
  uploads, which Transfers then says, "Lasterm will quit when these uploads end · Cancel" (Cancel is
  `cancel_quit_when_finished`). A shell without these commands changes nothing.

**Connection flow:**
1. UI loads → `fetch /api/health` to verify hub
2. WS connect to `/ws` with auth token
3. `fetch /api/hosts` → populate host rail
4. User selects host → `fetch /api/channels?host_id=X` → populate sidebar
5. User clicks channel → WS: ATTACH → receive SNAPSHOT → restore xterm → stream OUTPUT

**State management:**
- Pinia store for: hosts, sessions, channels, config, write-locks
- Reactive: WS messages update store → Vue reactivity updates UI
- Persistent: the tabs and their splits are kept in the browser's `localStorage` (`useLayout`), and so is the files panel's state (`lasterm:files:*`, above). The hub keeps no layout (STORAGE.md § 3.5)

**Client and hub versions (browser):** the hub is the source of truth for the UI it
serves (#132). A tab loaded before a hub upgrade keeps running the old JavaScript
while its WebSocket reconnects to the new hub, so on every connection the client
compares its build (`VITE_BUILD_HASH`) with the hub's (`build` in `GET /api/health`),
and takes a chunk that fails to load (`vite:preloadError`) for the same news. A hidden
tab reloads at once; a visible one shows a banner, "Lasterm was updated on the hub",
and reloads when the user presses Reload or hides the tab. The reload is an ordinary
one: panes reattach and restore from the hub, and the tab comes back on the host it
was showing, which it keeps in `sessionStorage` (per tab, so a new tab still opens on
the first host). A tab also records there the build it reloaded from, and a page that
comes back still running that build (a cached `index.html`) shows the banner instead
of reloading again. A `dev` build on either
side never triggers, nor does the Vite dev server. The desktop does none of this: its
UI is bundled with the app, so a reload would load the same one, and a desktop driving
a remote hub will negotiate a protocol version instead (#132, #193). All of it lives in
`composables/useHubUpdate.ts`, which the installable PWA (#561) extends with its
service worker's update lifecycle, below.

**Installable PWA (#561).** The hub serves a web app manifest, `/manifest.webmanifest`
(name, icons, `display: standalone`, `start_url` and `scope` at `/`, colours from the
default theme's tokens), and a service worker, `/sw.js`, whose scope is `/`: exactly
what the hub serves. The worker holds very little, since the hub decides which UI a
page runs (`pwa/worker-routing.ts`):
- **Navigations** go to the network first, every time, and nothing caches `index.html`,
  so an older page is never served while the hub answers. When the hub does not answer,
  the page is a small "hub unreachable" one the worker builds itself, which reloads once
  `/api/health` answers.
- **`/assets/*`** is cache-first, in a cache named after the build. Only a 200 whose
  content type matches the file's extension is kept, and a worker that takes over drops
  the caches of other builds.
- **Everything else** reaches the network untouched: `/api/*`, `/ws`, the asset-token
  files under `/public/*`, any request carrying credentials, and the root files (the
  worker, the manifest, the icons), which HTTP caching handles.

The hub keeps its side of that: hashed assets are served `immutable` for a year;
`index.html`, the worker and the manifest `no-cache`; other files for an hour. A file
missing under `/assets/` is a 404, never the SPA's `index.html`, which a cache would
otherwise hold under a script's name. Both the SEA's embedded files and a `static/`
directory on disk are served that way (`web-ui-files.ts`).

Updates take the path above, in one place (`pwa/service-worker.ts`):
- a worker that installs while an older one controls the page calls `signalUpdate()`.
  One of the build the page already runs, loaded from the network before the worker,
  just takes over: there is nothing to reload;
- applying the update, from the banner or a hidden tab, asks the waiting worker to
  `skipWaiting`, waits for `controllerchange`, then reloads;
- a build mismatch found on a connection asks the registration to `update()` first, so
  the reload finds the new worker there.

Every reload still goes through the watcher, so its loop guard holds with the worker in
the path. The worker is hand-written, with no dependency, and `vite.config.ts` builds it
after the app as a separate classic script with the build baked in, so each build's
worker is an update. A precaching plugin such as vite-plugin-pwa would add Workbox for
the opposite default: serving a cached `index.html`.

It registers only in a browser, never under the desktop runtime, whose UI is bundled;
never under the Vite dev server; and only in a secure context. A browser that refuses
it is logged once at debug, and the app works as it does without one.

**Which setups are installable.** A browser reaches the hub at `https://127.0.0.1:<port>`,
the address the hub prints (and `--open` opens), and pairs with `lasterm pair`
(SECURITY.md § 2.3). What decides is whether the browser trusts the hub's certificate
without an exception:

| Setup | Service worker | Installable |
|-------|----------------|-------------|
| The hub's generated certificate (the default), reached through the browser's certificate exception | Refused: Chromium browsers register no worker on a page with a certificate error ("An SSL certificate error occurred when fetching the script"), and other browsers may refuse too | No. No offline page and no worker; updates still reach the tab through the watcher above. Whether a browser offers to install from the manifest alone is its own decision |
| An operator certificate (`[server]` `tls_certificate` and `tls_key` in `config.toml`) from a CA the browser trusts, whose SAN covers `127.0.0.1` | Registered | Yes |
| The desktop app | Never registered | Not applicable: it is the installed app |
| The Vite dev server | Never registered | No |

The generated certificate is a self-signed leaf for the IP address `127.0.0.1` alone,
with `CA:FALSE`. Nothing makes a browser trust it, and Lasterm installs nothing into a
trust store: trusting it, or supplying a certificate from a CA of one's own, is the
operator's decision. `localhost` is not in it, so the address to use is `127.0.0.1`.

An installed app, its worker and its storage (the paired token, the layout) belong to
one origin, and the port is part of it. The hub takes a new OS-assigned port at each
start unless one is given, so an installed app needs a fixed one: `--port` or
`LASTERM_PORT`.

A worker registered while the certificate was trusted keeps answering navigations if
it stops being trusted: the page then says the hub is unreachable, and links to
`/api/health`, which the worker leaves to the browser, so the browser's own certificate
error shows. Clearing the site's data in the browser removes the worker.

### 3.5 Agent Binary Distribution

The agent binary reaches the machine it runs on through two distinct, deliberate paths.

**Local agent (same OS/arch as the hub) — bundled.**
The hub ships with the agent binary for its own platform, co-located with the hub (the SEA resolves it
next to itself via `sea-agent-resolver`; the desktop bundles it as a Tauri sidecar). Local sessions use
this agent. It is therefore available **offline and immediately** at install, and its version always
matches the hub by construction. A terminal app must open a local shell without a network round-trip, so
this is never fetched. A daemon an older hub started outlives a hub restart, and keeps its terminals; the
new hub tries to replace it once it holds none of this hub's terminals, and keeps it if it refuses to
stop (#805, § 3.3). Whether it outlives a Microsoft Store install is not established
(STORE-UPDATE-NOTICE).

**The hub's native addons — installed beside it.** `lasterm_hub_lock.node` and
`lasterm_tls_identity.node` sit in the hub executable's own directory, and the single executable loads
them from there (`installed-addon.ts` in `@lasterm/shared`, #889). It embeds a manifest written when it
was built, `addons.json`, with the size and SHA-256 of each, and refuses to start when one is missing or
holds other bytes (SECURITY.md § 4.5). Nothing is extracted or written to disk to load them.

- **Desktop.** They are Tauri resources (`bundle.resources` in `tauri.conf.json`), which Tauri copies
  beside the executables in its build output and installers. The MSIX that `pack-msix.ps1` stages puts
  them at the package root, beside `lasterm-hub.exe`, where the sidecar's `process.execPath` points: they
  are part of the package the Store signs, installed read-only under `Program Files\WindowsApps`.
- **Standalone hub.** A release publishes the Windows hub as `lasterm-hub-<triple>.zip`: the executable
  and its two addons, which must stay together in one directory. The agent is published separately, as
  above.
- **From source** (`pnpm dev`, the specs) nothing changes: the hub loads the addons cargo built, from the
  cargo target directory.

The executable embeds no native addon at all: SQLite is `node:sqlite`, built into its Node (#893).
Earlier versions extracted their addons to the cache directory (§ 7) at every start; a start of the
single executable removes what they left there.

**Remote agents (other OS/arch, for SSH hosts) — fetched on demand.**
The hub does **not** bundle agents for platforms other than its own. When deploying to a remote host whose
`os/arch` is not yet cached, the hub downloads the matching release asset
(`lasterm-agent-<triple>-<version>`) from GitHub Releases — version-matched to the hub, verified against
`SHA256SUMS-<version>.txt`, placed in a hardened (0700, owned, non-symlink) cache — then uploads it to the
remote host over SFTP. Pre-population is available via `lasterm-hub agent fetch <os-arch>|--all`.

On a POSIX host the upload goes to a hidden temporary file beside the target, is made executable, and only
then is renamed over the target (`posix-rename@openssh.com`, or `mv -f` where the server lacks it). A remote
daemon still running the old binary keeps it, and the host reports that daemon as outdated until it is
replaced (#456, #555): by the hub itself once it holds none of this hub's terminals and no other hub holds
any there (#805), or by someone, with Replace, which ends them. The notice then says the new agent is
installed and waits for that. A
temporary a crash left behind is removed by a later upload to the same directory once the remote's own
clock says it is an hour old: another hub may be uploading there, and its file is always younger (#127,
#559). A Windows host gets the same temporary, and PowerShell moves it into place (#725). Its agent runs on
stdio and lives as long as its connection, so another hub's session on the same account may be running it,
and Windows will not overwrite, delete or rename over a running executable, though it renames one: the
current file is renamed aside (`lasterm-agent.exe.old-<16 hex>`), the upload takes its name, and the running
agent keeps its image. A move refused by another process holding the file is tried again for about two
seconds. The same script then deletes every file set aside that nothing runs any more, and every temporary an
hour old by the remote's clock.

Where the SSH server offers no SFTP (`Subsystem sftp` removed, a dropbear without sftp-server, some
appliances), the agent travels over an exec channel instead (#722). Each connection asks for the SFTP
subsystem once, as soon as it is up, and the host's status carries a refusal as a note
(`sftp_unavailable`, PROTOCOL.md § 4.7), before any terminal is asked for. The binary is then streamed on
the channel's stdin: on a POSIX host to `cat` into the same hidden temporary file (`umask 077`), on Windows
to a PowerShell `-EncodedCommand` script that receives the path as Base64, creates the missing directories
and copies stdin into the temporary, under cmd.exe and a PowerShell `DefaultShell` alike. The byte count and the
SHA-256 of what arrived are checked against the local binary before the same steps move it into place. SFTP
stays the first choice; it is also skipped when it cannot be opened, and an upload that fails both ways
names both.

On POSIX hosts, the hub frames the replies to its platform, path, digest and upload-size commands
so shell startup messages stay outside the reply. A fresh install requires an absolute remote home
directory. Daemon attachment and the stop lookup use the same framed state-directory lookup,
preferring an absolute `XDG_STATE_HOME` and falling back to an absolute `HOME`.

**Windows hosts under either shell (#714).** Win32-OpenSSH runs an exec request as
`cmd.exe /c "<command>"`, or as `powershell.exe -c "<command>"` when its `DefaultShell` names
PowerShell, and the hub does not know which. Every command it sends there works under both:
- the architecture: `echo <marker>%PROCESSOR_ARCHITECTURE%`, which cmd.exe answers, then, when the
  answer is not one (PowerShell prints `%PROCESSOR_ARCHITECTURE%` as it is), PowerShell's
  `$env:PROCESSOR_ARCHITECTURE`;
- an agent already there: one PowerShell script that searches as `where.exe lasterm-agent` does (the
  current directory, then each PATH entry, with every PATHEXT extension), then LocalAppData, then
  Program Files (`lasterm\lasterm-agent.exe`), and prints every path it found as Base64 of its UTF-8
  bytes. Not `where.exe` itself: it prints in the console's code page, which loses a non-ASCII PATH
  entry (#749);
- the install folder, the hash, the upload over an exec channel, the move into place and the launch:
  PowerShell, the path given and returned as Base64 data, with .NET calls only.

No path reaches either shell as text, so a Windows path is accepted whatever characters a file name
may hold, `%`, `!`, `$`, quotes and non-ASCII included, drive-absolute (`C:\…`) or UNC
(`\\server\share\…`, as a known folder redirected to a network share is). A path the hub refuses holds
a `"`, which no file name does, or a control character, or is neither form.

**What a PowerShell profile may do (#749).** Under a PowerShell `DefaultShell`, the account's profile
runs before every command the hub sends, the agent's included, and cmd.exe runs its AutoRun the same
way. The hub copes with what a profile usually does:
- **Print, before the command.** Every Windows command prints a marker line
  (`lasterm-reply-4d9b1f`), then its answer, and the hub reads only what follows the last marker. The
  agent's frames start at its HELLO: up to 64 KiB printed before it are skipped, and past that the
  connection fails, saying how many bytes the shell printed and whose profile to look at. After HELLO,
  framing is as strict as ever.
- **Take its time.** The first command of a connection may take its own bound plus 30 s; what it took,
  the shell's start-up included, up to those 30 s, is added to every later command's bound and to the
  wait for HELLO on that connection (`shellStartAllowance`).

What a profile must not do:
- print after the command (from an exit handler, say), or more than 64 KiB before the agent starts;
- read stdin: the upload over the exec channel and the agent's frames arrive there;
- end the shell (`exit`) or fail it, or take longer than 30 s;
- redefine `echo` or `powershell`, which the hub's commands call.

SFTP has no such marker: by Win32-OpenSSH's source, sshd starts its SFTP server through the same
shell, so a profile that prints would break it, and the agent then travels over the exec channel
(#722). A profile that stays silent and fast, or a
`DefaultShellCommandOption` of `-NoProfile`, avoids all of this; see
[`SSH_SERVER.md`](SSH_SERVER.md).

Two properties follow:
- **The remote host never needs outbound internet** — the *hub* fetches on its behalf, and the binary
  travels hub → remote over the existing SSH connection (SFTP, or an exec channel without it). Deploying
  to a remote host is inherently online (it is an SSH connection), so the fetch always has connectivity.
- **Bundling every target triple in every installer is unnecessary** (and would bloat installers and defeat
  the fetch-on-demand design), so it is not done.

**Air-gapped hub caveat.**
The one case the fetch path cannot serve is a **hub that itself has no outbound internet**. There, a fetch
fails with an actionable error naming the manual gesture (download URL, cache path, and the exact filename
to rename to). The operator downloads the binary (and its `SHA256SUMS`) on a connected machine, transfers
it, and places it in the binary cache; the deployer then treats it like any cached binary. A GUI
agent-manager (list cached/missing agents per `os/arch`, fetch button, and an **import-with-integrity-check**
flow for air-gapped transfers) is a planned follow-up to the existing CLI — an imported binary must still
be integrity-verified (confirmed SHA256 or an imported `SHA256SUMS`) so it does not bypass the trust the
fetch path enforces.

**Trust model by provenance.** Bundled = build provenance (compiled and shipped together). Fetched = HTTPS
+ `SHA256SUMS` + hardened cache + atomic placement. Manually placed = operator-verified. In all three, a
binary found **already present on the remote host** still goes through the deployer's TOFU/verification gate
(`AGENT_BINARY_REJECTED`/`UNTRUSTED`) when the hub has no copy of its own; with one, it uploads that copy,
or finds it already there, without asking, by design. The deployer keeps the hash of that copy for the host,
and later takes that exact binary without asking when the hub has no copy and none to download. A packaged
hub that cannot download the copy it lacks refuses the connection (SECURITY.md § 3.3c). (Agent fetch + version-aware deploy: see #77.)

## 4. Entity Model

```
Host (permanent config)
 ├── id: string (ULID)
 ├── type: 'local' | 'ssh'
 ├── label: string (unique)
 ├── sshHost?: string
 ├── sshPort?: number
 ├── sshAuth?: 'agent' | 'key' | 'password'
 ├── sshKeyPath?: string
 ├── sshConfigHost?: string | null     // ssh_config Host alias
 ├── sshUser?: string | null           // ssh_config User override
 ├── sshFingerprint?: string | null    // SHA256:<base64> of trusted host key
 ├── iconType: 'auto' | 'emoji' | 'image'
 ├── iconValue?: string
 ├── color?: string                    // hex #rrggbb, auto from label hash if null
 ├── profileJson?: string              // JSON-encoded TerminalProfile (layer 3 overrides)
 ├── trustRemoteHints: 'apply' | 'ask' | 'ignore'
 ├── defaultCwd?: string
 ├── elevationMethod?: 'sudo'|'doas'|'pkexec'|'gsudo'|'custom' | null
 ├── customCommand?: string | null     // used when elevationMethod = 'custom'
 ├── hostGroupId?: string | null       // FK → HostGroup
 ├── sortOrder: number
 ├── discoveredShells?: string[]       // shells found on remote at last connect
 ├── discoveredShellsAt?: string       // ISO 8601 — when shells were last probed
 ├── discoveredDefaultShell?: string   // the agent's default at last connect (#794): SHELL, or on Windows
 │                                     // pwsh, else powershell.exe, else COMSPEC (#804; PROTOCOL.md § 3.1);
 │                                     // its profile is the host's default while the user chose none (#802)
 ├── os: 'linux' | 'darwin' | 'windows' | null    // null = auto-detect on first connect
 ├── arch: 'x64' | 'arm64' | null                 // null = auto-detect on first connect
 ├── sshProxyHostId?: string | null    // jump host this hub knows (§ 4.5b)
 ├── sshProxySpec?: string | null      // or a jump given as user@host:port
 ├── sshProxyUser?: string | null      // with sshProxyHostId: the user the jump is reached as, over its host's (#1047)
 ├── sshProxyPort?: number | null      // with sshProxyHostId: the port it is reached on, over its host's (#1047)
 ├── sshProxyFingerprint?: string | null // the key pinned for a jump given as a spec, or for a saved host reached on another port than its own (#1047)
 ├── sshRemoteDaemon?: boolean | null  // keep an agent running there (#79); the Add Host dialog preselects Yes; null follows [ssh] remote_daemon
 ├── connectTimeoutSeconds?: number | null  // 20-120 s for each wait of a connection (#1034); null: ~/.ssh/config ConnectTimeout >= 20 s, else the hub's own limits (PROTOCOL.md § 4.4)
 ├── agentSha256?: string | null       // SHA256 of the pinned remote agent binary
 ├── createdAt: string                 // ISO 8601
 └── updatedAt: string

ChannelGroup (organizational, per host)
 ├── id: string (ULID)
 ├── hostId: FK → Host
 ├── name: string
 ├── sortOrder: number
 ├── collapsed: boolean
 └── createdAt: string                 // ISO 8601

Session (runtime, tied to connection)
 ├── id: string (ULID)
 ├── hostId: FK → Host
 ├── status: 'starting' | 'active' | 'detached' | 'disconnected' | 'closed'
 ├── createdAt: string                 // ISO 8601
 └── updatedAt: string

Channel (PTY instance)
 ├── id: string (ULID)
 ├── sessionId: FK → Session
 ├── groupId?: FK → ChannelGroup
 ├── title?: string                    // user-editable label
 ├── shell: string
 ├── args?: string[]
 ├── cwd?: string
 ├── envJson?: string                  // JSON-encoded Record<string, string>
 ├── cols: number
 ├── rows: number
 ├── status: 'born' | 'live' | 'orphan' | 'dead'
 ├── exitCode?: number
 ├── endReason?: 'killed' | 'stopped'  // why the hub ended it, when it did (#580, #592; STORAGE.md § 3.4)
 ├── profileJson?: string              // JSON-encoded TerminalProfile (layer 4 overrides)
 ├── isWelcome?: boolean               // hub-created welcome channel flag
 ├── icon?: string                     // emoji or icon name
 ├── directProcess?: boolean           // true = process mode (no shell wrapper)
 ├── dynamicTitle?: string             // title set by escape sequence (OSC 0/2)
 ├── processTitle?: string             // process name reported by agent
 ├── displayTitle?: string             // computed: dynamicTitle ?? processTitle ?? title
 ├── launchProfileId?: string          // FK → LaunchProfile used to create channel
 ├── elevated?: boolean                // was launched with elevation
 ├── elevationMethod?: string          // elevation method used at spawn time
 ├── createdAt: string                 // ISO 8601
 └── updatedAt: string

LaunchProfile (reusable spawn template)
 ├── id: string (ULID)
 ├── name: string
 ├── shell: string
 ├── args?: string[]
 ├── cwd?: string
 ├── env?: Record<string, string>
 ├── mode: 'shell' | 'process'
 ├── elevated: boolean
 ├── supportedOs: 'linux' | 'darwin' | 'windows' | 'any'
 ├── iconType: 'auto' | 'emoji' | 'image'
 ├── iconValue?: string
 ├── color?: string
 ├── profileOverrides?: Partial<TerminalProfile>
 ├── reportDirectory: boolean          // its PowerShell reports its directory (#839)
 ├── sortOrder: number
 ├── createdAt: string                 // ISO 8601
 └── updatedAt: string

A host lists the launch profiles it can run, and may override each: pin it, hide it, or make it
its **default profile**, one per host. The default is the profile a new terminal starts there when
it names neither a shell nor a profile, the ✓ of the profile menu and what Ctrl+Shift+1 starts,
on the local host as on an SSH host. Its user chooses it in Edit Host (Default Shell) or in
Settings › Profiles › Per-Host Overrides; while they have chosen none ("Automatic"), it is the
profile the hub gives the default shell the host's agent reports, which follows that shell when it
changes. A host with no profile starts its agent's default shell (#802).

CacheIndex (per channel, hub-side)
 ├── channelId: FK → Channel
 ├── lastSnapshotChunkId: FK → Chunk?
 ├── lastSeq: number
 └── lastSeenAt: ISO timestamp

TerminalProfile (config override — used in layers 3 & 4)
 ├── fontFamily?: string
 ├── fontSize?: number
 ├── theme?: string                    // theme name
 ├── themeOverrides?: Record<string, string>   // color overrides
 ├── cursorStyle?: 'block' | 'underline' | 'bar'
 ├── scrollback?: number
 └── …                                 // every [terminal] key of CONFIG_REFERENCE.md, camelCased:
                                       // bell, wallpaper, background, envMode, env, whenEnded,
                                       // transfer* (§ 6)

TabLayout (workspace persistence)
 ├── type: 'tabs'
 └── tabs: TabEntry[]
     ├── channelId: string
     ├── label?: string
     └── panes?: PaneLayout
         ├── direction: 'horizontal' | 'vertical'
         ├── ratio: number              // 0–1 split ratio
         ├── first: PaneLayout | { channelId: string }
         └── second: PaneLayout | { channelId: string }
```

### 4.1 Naming Convention

All protocol messages use **snake_case** for field names (e.g., `channel_id`, `cursor_x`). TypeScript interfaces in `@lasterm/shared` use **camelCase** (e.g., `channelId`, `cursorX`). The MessagePack codec layer handles conversion at encode/decode boundaries.

### 4.2 State Transition Rules

**Session transitions:**

| From | To | Trigger |
|------|----|---------|
| starting | active | SSH connected + HELLO received (or local PTY spawned) |
| active | disconnected | SSH connection lost (ssh2 'close' event); or its user's Disconnect or Reconnect, when a remote daemon keeps its terminals (§ 5.5b) |
| active | closed | Its user's Disconnect or Reconnect, when its agent runs on stdio: its terminals end (§ 5.5b) |
| active | detached | All clients DETACH from all channels in session AND no channels LIVE |
| disconnected | starting | Its user's Connect or Reconnect (§ 5.5b) |
| disconnected | active | SSH reconnect succeeds + HELLO received |
| disconnected | closed | The reconnect loop observes five minutes elapsed after a stdio connection, or after a connection of unknown type with effective daemon preference No (§ 5.5) |
| detached | active | Any client sends ATTACH for a channel in this session, or starts a terminal on its host (it joins this session) |
| detached | closed | Session detach timeout (configurable, default 1h) |

**Channel transitions:**

| From | To | Trigger |
|------|----|---------|
| born | live | First client sends ATTACH for this channel |
| live | orphan | Last attached client DETACHes (PTY still running) |
| orphan | live | Client sends ATTACH |
| live | dead | Agent reports CHANNEL_EXIT (PTY process exited) |
| orphan | dead | Agent reports CHANNEL_EXIT or session CLOSED |

### 4.3 Local Host Initialization

On **first hub start** (meta.db is empty — schema_version table has version 1 but hosts table has 0 rows):

1. Hub creates a local host record: `{ type: 'local', label: 'local', icon_type: 'auto', color: null }`
2. This host appears in the host rail as the first entry (always present, cannot be deleted)
3. On first UI load with no active channels: auto-spawn a local shell channel and open it

The hub finds this host by `type = 'local'`, never by its label, which the user may change; the
host id `local` in a request is an alias for it. A profile holding several local hosts (a hub that
went by the label created another after a rename, #658) uses the oldest, lists it first, and
deletes none.

### 4.4 Remote Visual Hints Lifecycle

**Not wired today.** The Rust agent sends no `visual_hints` in HELLO (§ 3.2), and the hub reads
none: the resolver keeps a layer 3.5 (`ConfigResolver.setAgentHints`), which nothing fills, so
it is always empty. A host's "Remote Hints" setting (`trust_remote_hints`) is stored and has
nothing to act on. What follows is the design, should an agent send hints.

Agent visual hints from HELLO are **ephemeral** (session-scoped, not persisted):

1. Agent sends HELLO with `visual_hints: { badge, theme_overlay }`
2. Hub stores hints **in memory** (on the Session object, not in DB)
3. Config resolver applies hints as Layer 3.5 for all channels of this session
4. On session CLOSED: hints are discarded
5. On SSH reconnect: agent sends new HELLO with fresh hints
6. Rationale: hints may change between agent restarts (e.g., load badge)

User-configured host overrides (Layer 3) are persistent in meta.db and are not affected by agent hints.

### 4.5 SSH Auth Method

Each host record specifies exactly one auth method via `ssh_auth` field (`'agent'`, `'key'`, `'password'`). There is **no fallback chain**. If the chosen method fails, the connection fails and the user must reconfigure.

`POST /api/hosts`, `POST /api/hosts/import` and an edit that turns a local host with no method into an SSH one give a method to an SSH host sent without one, and migration 027 gave one to the SSH hosts stored without it before (#917): `key` when the host names a key path, and `agent` otherwise (PROTOCOL.md, CreateHost). Any other edit changes the method only when it sends one, and a duplicate copies it as stored, none included. A session uses the stored method to connect to the host and to go through it to another host. Connecting to or through an SSH host stored without a method, as an internal writer can leave one, is refused; none is picked for it.

- `agent`: the agent this machine publishes — `SSH_AUTH_SOCK` where there is one, and on Windows the OpenSSH agent's named pipe, which no variable announces. Fail if no agent answers.
- `key`: read private key from `ssh_key_path`. If passphrase-protected, prompt user via UI dialog. A
  passphrase that does not decrypt the key is asked for again, saying so, until one does or the
  user cancels; a cancel is not reported as a failure (`AUTH_CANCELLED`, #812). When the running
  agent holds that same key, it signs instead and nothing is asked (#876): the key's public half,
  read without the passphrase (an `openssh-key-v1` file's public section, or `<key>.pub`), is
  matched against the agent's identities before dialling, and only that key is offered. This is
  not a second method: the server sees the configured key either way. A key that needs no
  passphrase, a legacy PEM key without `.pub`, no agent, an agent without the key, and a host whose
  `~/.ssh/config` alias resolves `IdentityAgent none` keep the file. An agent that does not sign
  ends that connection, which is closed before the passphrase is asked, then dialled again with the
  file (SECURITY.md § 3.2).
- `password`: prompt user via UI dialog at connect time. **Never stored.** A password the server
  refuses is asked for again, saying so, and the host dialled again, until the server takes one or
  the user cancels (#815). A server that takes no password, or a failure of any other kind, is not
  asked for another.

### 4.5b Reaching a host through another (ProxyJump)

The host dialog's connection test travels the declared jump, with a session's jump and bastion rules; how it treats the target's key is in `docs/SECURITY.md` §3.3b.

A host may declare a jump, in one of two ways and never both:

| Field | Meaning |
|---|---|
| `ssh_proxy_host_id` | A host this hub knows. It brings its own `ssh_auth`, its own key path and its own pinned host key — nothing about it is described twice. |
| `ssh_proxy_spec` | `user@host:port`, the form `~/.ssh/config` writes. For a jump not linked to a host here: it authenticates through the SSH agent, and its key is pinned in `ssh_proxy_fingerprint` on the host that jumps through it, since no host row is linked to it, even when it names a saved host. |

The target's connection runs inside a channel opened on the jump (`forwardOut`), so the jump's connection ends with it, whatever ended it: the hub, the host, the network, or an attempt that failed. Every connection to the host goes through the jump, read afresh from the host's settings each time: the first one, the retry after its key is confirmed, the reconnect a pane asks for, and the automatic reconnect after a dropped link, which asks nobody and uses only a passphrase already cached for the jump. Only a connection someone is making pins a jump's key; a reconnect goes through what is already trusted (#609). The jump's host key is verified against what is already trusted for it, and a jump nothing trusts yet is refused rather than accepted on sight (SECURITY.md §3.3b). A chain (`ProxyJump a,b`) is refused, naming the number of hops.

A `ProxyJump` from `~/.ssh/config` is linked to a saved SSH host when it names that host's `~/.ssh/config` alias (exactly one saved host carrying it, not the one being added; compared exactly, as `ssh` matches `Host` names case-sensitively). `ssh` reads the jump's name as an alias and applies the user and port the jump writes over that alias's block, so `relay@gw:2200` is `ssh -l relay -p 2200 gw`: the saved host's address and sign-in apply and the jump's user and port win. The link carries them in `ssh_proxy_user` and `ssh_proxy_port`, each only where it differs from the saved host's own (null follows the host, including later edits to it), and they apply only with `ssh_proxy_host_id`. A jump on the saved host's own port is the saved host's server, and the saved host's pin still speaks for it; on another port it is another server, whose key is pinned in `ssh_proxy_fingerprint` on the host that jumps through it, as a spec's is, and the jump's port is part of the target's route. Revocation under the bastion's alias keeps applying. A jump naming a saved host by its address, which may have a `Host` block of its own, or an alias two saved hosts carry, is kept as written, a spec. The import decides this for each host it adds, against every saved host; the New Host dialog decides it when an entry is picked, and its connection test and `POST /api/hosts` then send and store that same jump: the create does not link (#1040, #1042, #1047).

### 4.6 Known Hosts Verification

A host key is stored on the host in meta.db (`hosts.ssh_fingerprint`) for its target route: target hostname and port plus the declared jump, including a saved jump's id and current address. Route edits clear the target pin; jump edits also clear the spec jump pin. Bastion address edits clear dependent target pins, and bastion deletion clears both dependent pins. User and label edits preserve trust. Reads and writes require the route the connection used; trust for this hub run is kept per saved host and that same route, for sessions, reconnects and connection tests, and never applies to another host on the route. On a first SSH connect to a
host with no pinned key (SECURITY.md § 3.3):

1. Hub receives fingerprint from ssh2 `hostVerifier` callback
2. Hub sends a UI notification: `{ type: "HOST_VERIFY", hostId, fingerprint, algorithm }`, saying
   what `~/.ssh/known_hosts` already believes about that key, which the hub reads and never writes
3. UI shows modal: "Trust host fingerprint? [sha256:XXXX] — [Trust once] [Trust permanently] [Cancel]"
4. "Trust permanently": hub stores the fingerprint in the meta.db hosts table
5. "Trust once": hub accepts for this host on this route, for this run of the hub only (until a later answer for them replaces it), before the host's pin
6. "Cancel": connection aborted, session CLOSED

With `[ssh] trust_known_hosts = true`, a first key that `known_hosts` already trusts is accepted
without asking: a session pins it, and a connection test pins it on a saved host's saved route
and otherwise records no trust for it. A key that changes under a pinned one is asked about in a Connect or a connection test, and refused by a
reconnect, unless it is the key that host last accepted for that route earlier in the hub run, and a jump host's key
is never asked about on the way to another host (§ 4.5b).

Recovery of known daemon terminals in the same hub run requires the original SSH account and
server-key fingerprint (§ 5.5). A key change during an outage leaves the session disconnected,
even if the new key is trusted for the saved host. Connect reports the identity mismatch
without offering to approve that key for the held session. The original key must still pass
the normal trust and revocation checks.

On a saved Linux SSH host from before the hub recorded daemon endpoints, explicit Connect and
Reconnect first try to resume the old daemon. When a verified probe finds no listener, the
initiating window can approve starting a separate agent on the authenticated SSH destination.
The host menu, terminal banner and Files Browser use the same flow. The old panels keep their
saved output even when ordinary ended terminals close automatically. Normal output size and
age limits still apply. New terminals use the separate agent. If it later expires, Connect or
Reconnect can recover it on a private socket on the same verified route.

If SSH cuts during startup, Connect and Reconnect check the same reserved socket. The hub
reports an unconfirmed launch while it cannot complete the connection and read the agent's
inventory. It keeps the reservation across session closure and daemon preference changes.
With the daemon disabled and no live terminals to recover, a new terminal can use stdio.

## 5. Data Flow Diagrams

### 5.1 Local PTY — Input/Output

```
User types "ls\n"
  │
  UI: xterm.js onData("ls\n")
  │
  UI → Hub (WS): INPUT { channelId: "ch-1", data: [0x6c, 0x73, 0x0a] }
  │
  Hub: find channel ch-1, verify write-lock
  │
  Hub → Agent (local daemon socket): [4-byte len][msgpack INPUT { channelId, data }]
  │
  Agent: find PTY for ch-1 → pty.write(data)
  │
  PTY → Agent: pty.onData(output)
  │
  Agent: feed output to the vt100 screen model (for screen state)
  Agent → Hub (local daemon socket): [4-byte len][msgpack OUTPUT { channelId, seqNo, ts, data }]
  │
  Hub: write to spool.db (chunk)
  │
  Hub → ALL attached clients (WS): OUTPUT { channelId: "ch-1", seqNo: 42, ts, data }
  │
  UI: xterm.js terminal.write(data) → renders on screen
```

Note: local and remote data flows are identical — only the transport differs (the local
daemon's socket, SSH stdio, or a remote daemon's socket through SSH). Hub never touches PTYs
directly.

### 5.2 Remote PTY — Input/Output

```
User types "ls\n"
  │
  UI → Hub (WS): INPUT { channelId: "ch-1", data }
  │
  Hub: find channel → session → SSH connection
  │
  Hub → Agent (SSH stdio): [4-byte len][msgpack INPUT { channelId, data }]
  │
  Agent: find PTY for ch-1 → pty.write(data)
  │
  PTY → Agent: pty.onData(output)
  │
  Agent: feed output to the vt100 screen model (for screen state)
  Agent → Hub (SSH stdio): [4-byte len][msgpack OUTPUT { channelId, seqNo, ts, data }]
  │
  Hub: write to spool.db (chunk); cache_index moves only with a snapshot (§ 5.3)
  │
  Hub → ALL attached clients (WS): OUTPUT { channelId, seqNo, ts, data }
  │
  UI: xterm.js terminal.write(data)
```

### 5.3 Attach + Snapshot Restore

```
Client connects, user clicks channel #bash (ORPHAN)
  │
  UI → Hub (WS): ATTACH { channelId: "ch-1" }
  │
  Hub: channel status ORPHAN → check if agent reachable
  │
  ┌─ Agent reachable:
  │  Hub → Agent: SNAPSHOT_REQ { channelId: "ch-1" }
  │  Agent → Hub: SNAPSHOT_RES { channelId, serialized, cols, rows, cursorX, cursorY }
  │  Hub: update cache (spool.db snapshot chunk + cache_index)
  │  Hub → UI: ATTACH_OK { channelId, snapshot, writeLockHolder, tailSinceSnapshot: [...] }
  │
  └─ Agent unreachable (cached mode):
     Hub: read last snapshot from spool.db
     Hub: read tail chunks since snapshot
     Hub → UI: ATTACH_OK { channelId, snapshot, writeLockHolder: null,
               tailSinceSnapshot: [...], cached: true }

UI: xterm.js restore snapshot → write tail chunks → channel LIVE (or cached READ-ONLY)
```

### 5.4 Agent Connection Lifecycle

**Local host:**
```
User clicks [+ channel] on local host
  │
  Hub: session exists for local host?
  │
  ├─ No → create Session (STARTING)
  │  Hub: connectOrLaunch(socketPath) → connect to daemon (or spawn it)
  │  Read HELLO from agent, send AUTH
  │  Session → ACTIVE
  │  Proceed to SPAWN
  │
  └─ Yes (ACTIVE) → reuse the daemon connection
     Hub → Agent: SPAWN { shell, cwd, env, env_unset, env_mode, cols, rows }
     Agent: build the environment (§ 6), spawn PTY, create the vt100 screen model
     Agent → Hub: SPAWN_OK { channelId: "ch-new" }
     Hub: create Channel record (meta.db), status: BORN → LIVE
     Hub → UI: channel available, auto-ATTACH
```

**Remote host:**
```
User clicks [+ channel] on remote host
  │
  Hub: session exists for host?
  │
  ├─ No → create Session (STARTING)
  │  Hub: ssh2.connect(host.sshConfig)    (through its jump host, when it has one)
  │  ├─ Success:
  │  │  ssh2.exec("lasterm-agent --stdio"), or, for a host that keeps a daemon,
  │  │  reach its socket over direct-streamlocal, launching it if nothing answers
  │  │  (through the relay where the SSH server refuses the forwarding, § 3, #755)
  │  │  Read HELLO from agent
  │  │  Session → ACTIVE
  │  │  Proceed to SPAWN
  │  └─ Failure:
  │     Session → FAILED → CLOSED
  │     UI: error notification
  │
  └─ Yes (ACTIVE) → reuse SSH connection
     Hub → Agent: SPAWN { shell, cwd, env, env_unset, env_mode, login_shell, report_directory, cols, rows }
     Agent: build the environment (§ 6), spawn PTY, create the vt100 screen model
     Agent → Hub: SPAWN_OK { channelId: "ch-new" }
     Hub: create Channel record (meta.db), status: BORN → LIVE
     Hub → UI: channel available, auto-ATTACH
```

### 5.5 Disconnect + Reconnect

```
SSH connection drops (network issue, or a host that stopped answering)
  │
  Hub: ssh2 'close' event
  Session → DISCONNECTED
  Hub → ALL clients: SESSION_STATE { sessionId, status: 'disconnected' }
  UI: overlay "Reconnecting..." on affected panes
  │
  Hub: reconnect loop (backoff: 1s, 2s, 4s, ... 30s cap)
  │
  ├─ SSH recovers:
  │  Agent HELLO → Hub checks channels
  │  ├─ A remote daemon (§ 3.2) still running: AUTH → AGENT_CHANNEL_STATE → the terminals
  │  │  it still holds are adopted → LIVE; those it no longer holds → DEAD
  │  └─ stdio: the agent ended with the connection, so each terminal not DEAD is started
  │     again, a new shell under its own id (SPAWN with channel_id)
  │
  └─ At least five minutes elapsed when the budget is checked: no new retry is scheduled
     ├─ Remote daemon: session stays DISCONNECTED. A later Connect can take up its listed terminals.
     └─ Stdio: session CLOSED, channels DEAD. Cached content remains viewable.
```

The deadline uses the mode of the lost connection, including when a host configured to
keep a daemon fell back to stdio. When the hub has no connection history for the session
in this run, it uses the host's effective daemon setting. An already scheduled attempt can
still start or finish after five minutes. When a retry reaches a daemon for a session whose
terminals last ran on stdio, the hub publishes the new connection only after a complete inventory.
If the link drops or the inventory times out, the old stdio terminals are still counted by
Disconnect and the retry deadline.

A session with terminals kept by a remote daemon in this hub run reconnects to an existing
daemon under its original SSH account and server-key fingerprint. If that identity or
daemon cannot be reached, the hub leaves the session disconnected and preserves its terminal
IDs, cached output and recordings. This applies when the server rotates its key during the
outage, even if a connection test trusted the new key. The hub takes up the terminals when it
receives the complete list within five seconds. An inventory timeout skips reconciliation for
that connection. If the published link of an automatic retry drops while the daemon is still
listing its terminals, an eligible further attempt uses the same retry budget and the next
backoff slot. Once recovery finishes on a live link, a later loss starts its own retry loop if
the host is still eligible for SSH retries (#1259).
If the host is edited to local, opening or restarting a terminal on that host fails while the
session still has kept SSH terminals. Restore the host's SSH settings before reconnecting them.
After recovery, once the last kept terminal ends, opening or restarting a terminal uses the
saved host preference. When a switch to stdio would close a connection still serving a transfer
or a terminal launch, the hub reports that the host is busy until that work finishes.
Disconnect can cancel a pending recovery, leaving the original session
disconnected and its terminals available for another Connect.
When the saved preference no longer requests a daemon and the automatic retry has yet to
connect an agent, an attaching pane receives cached output. An explicit Connect can take over.

A host that vanishes without closing TCP (power lost, rebooted at another address, the
network cut) sends no close, and its connection would look up until a write to it failed,
minutes after that write. So every SSH connection the hub opens (a host's own, which a
remote daemon is reached over too, a jump host's, a Test connection's) sends an SSH
keepalive request every 15 s, and ssh2 ends it 15 s after the third in a row has gone
unanswered: 60 s after the host's last answer, which is 45 to 60 s after it went silent (#607).
It can end sooner, when the hub's own TCP gives up retransmitting a request. Either way the
connection then ends like any other above, and a restart waits for the host (#605). The hub
logs why, once: `lost the connection to <host>:<port>: the host stopped answering its
keepalives`, or the socket's error.

A slow link is not taken for a silent one: a live server answers each request as it reads
it, and at most a channel window (about 2 MB) is queued ahead of a request or its answer,
so the 45 s the first unanswered request has are enough on any link carrying some 50 KB/s.
Only a slower link, saturated, could lose a connection that was alive. The values are fixed
(`packages/hub/src/session/ssh-keepalive.ts`), and no host setting changes them: a host that
could turn them off would bring #605 back for itself. Hosts used to show a "Keep Alive (s)"
value that nothing read; it is gone (STORAGE.md § 3.1).

The same connections have Nagle's algorithm off on their socket (#873). The hub uses ssh2's
JavaScript ciphers (its single executable stubs out the native binding), which write each SSH
packet in several pieces: length, body, tag. With Nagle on, all but the first waited for the
peer to acknowledge it, and a peer holding part of a packet acknowledges only when its
delayed-ACK timer fires, so each SFTP request and each keystroke paid tens of milliseconds. A
host behind a jump host is reached in a channel of the jump host's connection, whose socket
carries it (`packages/hub/src/session/ssh-nodelay.ts`).

With Nagle off, each of those pieces could leave as a TCP segment of its own, so the same sockets
also send what is written to them in one turn of the event loop as one write (#896): the first
write of a turn corks the socket, and a `process.nextTick` uncorks it before Node polls for I/O
again, so nothing waits past the turn that wrote it. A keystroke or an SFTP request then takes one
segment rather than three; behind a jump host, where the host's packet rides three of the jump
host's, one rather than nine. `end()` uncorks the socket itself, and `destroy()` is preceded by the
uncork, so what was written before either still leaves. A channel stream, the inner connection of
a jump, sends no segments of its own and is left as it is.

### 5.5b Connect, Reconnect and Disconnect, on request (#648)

A remote host's menu in the rail (right-click its badge) acts on its connection, and never on
the local host's. The hub does the work, through `POST /api/hosts/:id/connect`, `/reconnect`
and `/disconnect` (PROTOCOL.md § 6):

| Item | Shown when the host is | What the hub does |
|------|------------------------|-------------------|
| Connect | offline, or disconnected by its user | Connects it and readies its agent, deploying or checking the binary as for a first terminal, and starts no terminal. The same questions (host key, passphrase, agent binary) go to the window that asked. What a daemon still holds is taken up. The host shows `starting`, then `active` |
| Reconnect | live, being reached, or lost (`error`) | Closes the connection, then connects as above. A daemon's terminals survive and are taken up again. On stdio they end with the connection |
| Disconnect | live | Closes the connection. A daemon's terminals keep running on the host, their session `disconnected`, as after a hub restart. On stdio they end, and the session closes |
| Stop keeping an agent here | live, through its remote daemon (`connected_through_remote_daemon`) | Stops that daemon, then stores No for the host, so its next terminal runs over stdio (#674). The questions, the answers and what an unconfirmed stop leaves are in PROTOCOL.md § 6, `POST /api/hosts/:id/agent/stop-keeping`. A daemon left on a host this hub is not connected to is reached by the next row first |
| Keep the agent left here and connect | an SSH host whose OS is known, set to No or unset, with nothing connected | Reaches the daemon a hub left running there, never starting one, deploying or running stdio; once it has said what it holds, stores Yes for the host and takes up its terminals, so "Stop keeping an agent here" can then stop it (#701). PROTOCOL.md § 6, `POST /api/hosts/:id/connect` with `daemon_only` |

Terminals that end this way end `stopped` (PROTOCOL.md § 4.7): nobody aimed at one, so a
pane that sees it leaves it be. Before ending any, the hub refuses with how many
(`TERMINALS_WOULD_END`), and the client asks `N terminals on <host> will end.` before sending the
request again with `force`. A host whose daemon keeps them is never asked about.

Connect goes through the same acquisition as a SPAWN (`session-acquisition.ts`), so a SPAWN, a
restart or an attach that comes meanwhile waits for that connection rather than open a second
one beside it, which a daemon would take for a newer connection of the same hub and keep in
place of the first (#127). A reconnect the hub had waiting after a lost link gives way to Connect.
Connect joins an automatic retry that is checking a daemon's inventory to replace lost stdio if
the host still requests a daemon. With No saved, Connect starts a fresh stdio attempt instead.

An ordinary Connect joins a manual acquisition while its published SSH daemon is listing
terminals. After the required confirmations, Reconnect replaces that connection immediately,
including an acquisition begun by another Reconnect or by opening a terminal. The daemon keeps
its terminals. Host connection requests on the replaced link settle quietly, and a terminal open
still receives its own error. If the link drops on its own during inventory, each window with
an outstanding host connection request receives one connection error.

**After a Disconnect, the hub leaves the host alone** until someone acts on it. It keeps the
host in `userDisconnectedHosts` and:
- schedules no reconnect when a link closes or a keepalive gives up (`scheduleReconnect`);
- does not reach for it when a window attaches to one of its terminals: the attach is
  answered from the spool, and the pane says its terminal is not connected;
- refuses a start nobody asked for (`SPAWN` with `automatic`: a pane following "When a
  terminal ends", or waiting for its host, § 5.5), with `HOST_UNREACHABLE`; the pane waits for
  the host as for one that is away.

Acting on it is Connect, Reconnect, a new terminal opened there (the rail's +, the empty pane's
picker, the palette), or a Restart pressed on one of its terminals, from its pane, the sidebar or
the restart route; a pane's Reconnect over one of its terminals connects the host first. Each
reaches the host as usual and ends the hold.

The rail and the picker show such a host **disconnected**, apart from offline (never connected,
or its session closed) and from an error (lost, the hub reaching for it again): a hollow dot, and
"Disconnected" in its tooltip and its row. The hub says it in each `SESSION_STATE` of that host
(`disconnected_by_user`) and lists those hosts in `STATE_SYNC` (`user_disconnected_hosts`), since
a host whose connection ran its terminals has no session left to carry it.

**Nothing of it is persisted.** The hold lives in the hub's memory: a hub that restarts has
forgotten it, and reaches the host as it always did (§ 5.6, #79): a daemon's terminals stay
orphan until a window attaches to one, which reconnects the host.

### 5.6 Daemon Agent — Connect + Reconnect

```
Hub starts (or reconnects after restart)
  │
  Hub: connectOrLaunch(socketPath, config, binaryPath)
  │
  ├─ The connection is accepted (daemon already running):
  │  Agent → Hub: HELLO { version, capabilities, ... }
  │  Hub → Agent: AUTH { token, hub_key }
  │  Agent → Hub: AGENT_CHANNEL_STATE { channelId, title, pid, alive } (×N, this hub's only)
  │  Agent → Hub: CHANNEL_STATE_END
  │  Hub: reconcileChannelState()
  │  ├─ alive channels → adopt into session, update DB
  │  └─ dead channels → mark dead in DB, notify UI
  │  An agent older than the hub, holding none of its channels (#805):
  │  │  Hub → Agent: STOP { force: false }; a SPAWN meanwhile waits
  │  ├─ The connection ends → it stopped: connectOrLaunch again, which
  │  │  launches the binary beside the hub, and the SPAWN goes to it
  │  └─ OTHER_HUBS_HOLD_CHANNELS, or no answer → it is kept
  │  Normal operation resumes
  │
  └─ The connection fails (no daemon):
     Hub: spawn detached "lasterm-agent --daemon --socket <path>"
     Hub: retry the connection every 100ms (up to 5s)
     ├─ Accepted → HELLO, AUTH, and an empty channel state on a fresh start
     └─ Timeout → the error names the socket and the daemon log's last lines;
        there is no stdio fallback, so the SPAWN fails
```

### 5.7 Write-Lock Flow

```
Channel ch-1: Client A = WRITER, Client B = READER

── Tier 1: Auto-release ──
A disconnects → lock kept for A's window for 10 s (#846)
  → Hub broadcasts WRITE_LOCK { holder: null, reserved: true }; nobody types or resizes
  ├─ A's window attaches again (reload, reconnect) → WRITE_LOCK { holder: A's new client }
  ├─ B sends WRITE_CLAIM → lock granted at once → WRITE_LOCK { holder: B }
  └─ 10 s pass → lock freed → WRITE_LOCK { holder: null }, then to B if B is the only one left
A disconnects, its AUTH named no window → lock freed at once, as on the last line

── Tier 2: Request/Approve ──
B → Hub: WRITE_CLAIM
Hub → A: WRITE_REQUEST { from: B }
A → Hub: WRITE_GRANT { to: B }  (or WRITE_DENY)
Hub: transfer lock → broadcast WRITE_LOCK { holder: B }

── Tier 3: Force override ──
B → Hub: WRITE_FORCE
Hub: immediately transfer → A gets WRITE_REVOKED
Hub: broadcast WRITE_LOCK { holder: B }
```

The writer also decides the terminal's size, which is its PTY's (#831). Its pane's fit is sent as
RESIZE; the hub drops any other client's, and tells every attached client the new size
(`CHANNEL_SIZE`, PROTOCOL.md § 4.3). The readers draw the terminal at that size rather than at
their own. With no writer, the size stays put. When the lock changes hands, the new writer's fit
becomes the terminal's size.

A writer that reloads or reconnects comes back on a new socket, under a new client id. Its AUTH
names its window (a ULID the web keeps in sessionStorage, PROTOCOL.md § 4.1), and the hub keeps the
lock for that window, under the same token, for 10 s after its socket closes (#846). Meanwhile
nobody writes and nobody decides the size, so the writer gets back both the lock and the size it
left, rather than coming back a reader of a terminal sized for whoever was left. Any client can
still take the lock during those seconds with a claim, which is granted at once.

## 6. Config Cascade

```
Layer 1: Built-in defaults (code)
  │ font: "Consolas", "Liberation Mono", "Courier New", monospace; fontSize: 14; theme: catppuccin-mocha
  │
Layer 2: config.toml (see § 7 for platform paths)
  │ Overrides: any [terminal] key (CONFIG_REFERENCE.md)
  │
Layer 3: Host profile (meta.db hosts.profile_json)
  │ Overrides: any terminal setting — per host
  │
Layer 3.5: Agent visual hints (from HELLO)
  │ Overrides: badge, theme_overlay — if trust policy = "apply". Empty today (§ 4.4)
  │
Layer 4: Channel profile (meta.db channels.profile_json)
  │ Overrides: any terminal setting — per channel
  ▼
Resolved config → xterm.js instance
```

Terminal background profile keys cascade through the same four layers:

| TOML key | Profile key | Values | Default | Notes |
|----------|-------------|--------|---------|-------|
| `background_mode` | `backgroundMode` | `image`, `solid`, `transparent` | `image` | `image` keeps existing wallpaper behavior; `image` with no wallpaper renders solid. In browser clients, `transparent` renders solid. |
| `window_effect` | `windowEffect` | `none`, `mica`, `acrylic`, `vibrancy-under-window`, `vibrancy-sidebar`, `vibrancy-hud` | `none` | Desktop-only native effect, used only when `backgroundMode` resolves to `transparent`. A Windows material (`mica`, `acrylic`) needs an opaque main window, since DWM paints its materials for a window and skips one carrying per-pixel alpha; every other value needs the transparent one. Which of the two a window is, is settled when it is created, so moving between them takes effect at the next launch and the client says so; moving between materials applies at once. The picker offers `none`, `mica` and `acrylic` on Windows 11 and the vibrancy variants on macOS; any other value resolves to `none`. |

The environment a terminal is spawned with cascades through the same layers, and is the one profile key **merged rather than replaced**:

| TOML key | Profile key | Values | Default | Notes |
|----------|-------------|--------|---------|-------|
| `env_mode` | `envMode` | `inherit`, `minimal` | `inherit` | What the PTY's environment starts from, applied by the agent on the host (#576): `inherit`, the agent's own environment; `minimal`, only what programs need to run (`HOME`, `PATH`, the locale…), taken from it and never invented. The lists are in PROTOCOL.md § 3.2. Either way the agent then drops the inherited `NO_COLOR` and sets the terminal's identity: `TERM=xterm-256color` on Unix, `COLORTERM=truecolor`, `TERM_PROGRAM=lasterm`, `TERM_PROGRAM_VERSION`. |
| `env` | `env` | map of name → value or `null` | `{}` | This scope's **changes** to that start, never a snapshot of the result. A value sets the variable; `null` removes it, whether an outer scope set it or the agent would have passed it on (`false` in `config.toml`, which has no null). Merged key by key down the layers: a host changes what the global scope set, a channel both, and the same name set closer wins, either way. The hub resolves the layers into values and removals and sends them in SPAWN as `env` and `env_unset`; a launch profile's own `env`, then the spawn request's, are applied over them. On a Windows host names compare without case. Stored in the clear in `meta.db` and `config.toml`, like every other profile value: not a place for secrets. Reaches the terminals spawned after it and the ones restarted, never the ones already running. |

File transfer's keys (#835, part of #721) cascade through the same layers, save two that stop at
the host:

| TOML key | Profile key | Values | Default | Scopes | Notes |
|----------|-------------|--------|---------|--------|-------|
| `transfer_drop` | `transferDrop` | `upload`, `off` | `upload` | global, host, terminal | What dropping files on a terminal does. |
| `transfer_confirm_drop` | `transferConfirmDrop` | boolean | `true` | global, host, terminal | Ask before the upload a drop starts, showing where it goes. |
| `transfer_on_conflict` | `transferOnConflict` | `ask`, `replace`, `keep_both`, `skip` | `ask` | global, host, terminal | What an upload does with a file of the same name where it lands. |
| `transfer_follow_cwd` | `transferFollowCwd` | boolean | `true` | global, host, terminal | Upload into the shell's folder when it is known. |
| `transfer_fallback_dir` | `transferFallbackDir` | string, ≤ 1024 | `""` (the home) | global, host | Where an upload lands otherwise, and where the files panel opens when the shell's folder is unknown (#836). `${VAR}` is expanded on the host as the agent expands a launch profile's `cwd` (§ 3.3, Host Files). |
| `transfer_verify` | `transferVerify` | boolean | `true` | global, host | Check uploads by SHA-256 over SSH commands, on hosts whose server offers no SFTP. |

A paste of two or more lines can ask first (#1015), through one more key of the same four layers:

| TOML key | Profile key | Values | Default | Notes |
|----------|-------------|--------|---------|-------|
| `paste_warning` | `pasteWarning` | `auto`, `always`, `never` | `auto` | When a paste of two or more lines waits on a card over the pane (how many lines, the first three, Paste and Cancel) before any of it is sent. `auto` asks only while the program has bracketed paste off, as the pane's xterm last parsed it, so that each line would run as it arrives: cmd, and PowerShell with PSReadLine as measured (#1015), leave it off. A single line ending in one line break does not count. "Don't ask again" on the card writes `never` for the terminal's host or everywhere, through `planProfileWrite`. |

A terminal's profile refuses the two host keys (`HOST_ONLY_PROFILE_KEYS`). Every value is checked
where it is written, by `TERMINAL_PROFILE_VALIDATORS` (`@lasterm/shared`: the tables of
`file-transfer.ts` and `paste_warning`'s), and one in `config.toml` that a route would refuse is not
read. The window's settings of the files panel are global, in `[transfer]`
(`panel_side`, `open_on_drag`, `max_concurrent` 1–3, `show_hidden`), with how long unfinished folder
downloads are kept (`keep_unfinished_downloads_days` 0–365), and its width in
`[layout] transfer_panel_width` (240–4096 px); CONFIG_REFERENCE.md has them all.

A key set for a host or globally holds on a given terminal only once the overrides nearer to it
are gone: `planProfileWrite` (`@lasterm/shared`) plans that write, the value then each drop, and
says which overrides it drops so that a caller can say so first. "Always do this" on an ended
terminal writes `when_ended` through it; the files panel's options and an upload's conflict step
write theirs.

Settings › Environment shows, at host and terminal scope, the variables the host's agent would
start a terminal with in the chosen mode, asked live (`GET /api/hosts/:id/agent-environment`,
PROTOCOL.md § 3.18) and never stored: each can be removed or changed, others added, and the mode
reads "Inherited (customized)" or "Minimal (customized)" when the scope changes anything. At global
scope there is no single agent to ask; the changes are edited by name.

A terminal on an SSH host that runs the host's default shell, with no arguments, as a shell rather
than a direct process, starts as a **login shell**: `ssh host` gives one, and it reads
`~/.profile`, so `PATH` is right whatever the remote agent was started with. The default shell is
the shell of the host's default profile, which a new terminal runs in the place of `ssh host`,
whether its user chose it or the hub marked it for the agent's default (#802), or the one its
agent reported, which `ssh host` itself starts (#794); a terminal with no shell named runs the
agent's. The hub asks for it (`login_shell`), a Unix agent adds `-l` for a shell known to take it.
A Windows agent adds nothing: its default is a PowerShell (#804), and pwsh takes `-Login` only on
Linux and macOS. Local terminals are unchanged.

A launch profile with **Report its directory** (`report_directory`, #839) has its PowerShell say
where it is at every prompt, which its process cannot tell: `Set-Location` moves PowerShell's
location, not its process directory (#834). The hub sends it in the SPAWN of each of the profile's
terminals, restarts included; a Windows agent starts a `pwsh` or `powershell` whose arguments run
nothing of their own with `-NoExit -EncodedCommand` and `report-directory.ps1`, which wraps the prompt
the user's `$PROFILE` set so that it writes OSC 7 first (PROTOCOL.md § 3.2). The same script can go
in `$PROFILE` instead, on any host. Off by default.

Native effect resolution:

| Requested effect | Linux | Windows 10 | Windows 11 | macOS |
|------------------|-------|------------|------------|-------|
| `mica` | none | none | `mica` | none |
| `acrylic` | none | none | `acrylic` | none |
| `vibrancy-*` | none | none | none | matching macOS vibrancy material |

**Deep merge:** Object keys merge recursively. Scalars overwrite. `null` removes key. Arrays replace.

### 6.1 Agent Config (`[agent]` section in config.toml)

The `[agent]` section configures the local daemon agent. These settings are defined in the `AgentConfig` interface (`@lasterm/shared/agent-config.ts`):

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `socket_path` | string | Platform-dependent (see SECURITY.md) | UDS path (Linux) or named pipe `\\.\pipe\<name>` (Windows) for daemon communication. A non-empty Windows value that is not a pipe is refused by the hub (`getSocketPath`) and by the agent (`--socket`, `--stop`), never swapped for the default (#733) |

`buffer_per_channel` and `buffer_global` are not read: nothing applies them, and the away queue's bounds are constants (§ 3.2). A config.toml that still sets them loads as before.

### 6.2 Logging Config (`[logging]` section in config.toml)

The `[logging]` section is the single logging contract for both the hub and agent. The hub parses the section before initializing `HubLogger`, and passes the effective agent `level` and `format` through the same launch channel used for local daemon and remote stdio agents; an agent it launches gets `info` when its own level is `debug` or `trace`. For the hub, `format` governs only console/stderr rendering; the API-backing `logs/hub.jsonl` file is always JSONL when file output is enabled.

Every hub writes the security events of SECURITY.md § 7.1 through `HubLogger`, whatever `level` says. The rest of the hub's own log is written only by a hub started through `main.ts` (`pnpm dev`, and the daemon child outside the single executable); a hub started by `lasterm start`, which is what the desktop and the single executable run, writes the security events alone.

**Detailed logging (#1339)** is a second log, in files of its own (STORAGE.md § 12.3), turned on per machine while everything runs: this computer, which is the hub's, and each remote host. `hub.jsonl` holds INFO and above whatever the level.

- **By a switch** (`/api/logging`, PROTOCOL.md § 6): the machine is on for 24 hours, rounded up to a whole minute, then off by itself. Turning on one that is on keeps its end. The state is in `meta.db` (STORAGE.md § 3.11): it outlives a hub's restart, and an end that passed while no hub ran counts. A clock set back never makes a machine stay on for more than 24 hours and a minute from then.
- **By hand**: with `level` at `debug` or `trace` when the hub starts, every machine is on, without an end. One turned off then is an exception, kept until it is turned on. The ends set by switches wait meanwhile, and hold again at a start with another level. Turning every machine off also writes `level = "info"` in `config.toml`, if it still asks for detail.
- **What it makes happen.** The hub writes what it does for a machine that is on, and asks that machine's agent for the same (LOG_DETAIL, PROTOCOL.md § 3.23): when it starts to use a connection to it, at each change, and at least every minute while it is on. An agent without the capability is asked nothing, and its terminals are untouched.
- A host that is deleted, or becomes a local one, loses its state. A duplicate starts without one.
- **Settings › Logs** is where it is switched, for one machine or for all. The page shows what the hub answers, reads it again when the hub says it changed or a lost connection is back, and gives the folder a connected machine writes its logs in, once its agent told it. The desktop opens this computer's.
- **The logs of a machine are downloaded** as one `.zip` (PROTOCOL.md § 6), recording or not: a remote host's, which its installed agent gives over the SSH connection, with what the hub recorded about that host only, or those of the hub's computer. They go through the hub to the client and are never stored on it. One that could not give everything ends as a failed download. "Download" is on the row of each remote host, inactive while it is not connected, and in a browser on the hub computer's row too; a refusal shows on that row before any dialog.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `level` | string | `"info"` | Hub and agent log level: trace, debug, info, warn, error. `debug` and `trace` turn detailed logging on for every machine (above); `hub.jsonl` and the agents' usual logs then hold what they hold at `info` |
| `format` | string | `"jsonl"` | Console/stderr line rendering: `jsonl` for machine-readable JSON lines, `text` for human-readable single-line records. The hub file sink remains JSONL; the agent applies this to its own output stream. |
| `output` | string | `"file"` | Hub output target: stderr, file, both. `file` and `both` write JSONL to `logs/hub.jsonl`. |
| `max_age_days` | number | 30 | Age in days past which a hub started through `main.ts` deletes a channel log in `logs/channels/` as it starts (`log-gc.ts`); 0 keeps them. No hub writes channel logs (§ 7), so it deletes nothing. It never applies to `hub.jsonl`, which rotates at 10 MB (SECURITY.md § 7.1) |
| `max_size_mb` | number | 50 | Read only by the channel logger (`channel-logger.ts`), which nothing starts: it has no effect |
| `agent_files_kept` | number | 7 | Log files an agent daemon keeps, one per day it logs something; 0 keeps them all. Read when a daemon starts, local or remote, and passed as `--log-files-kept`; a remote agent that does not know the option is started without it (STORAGE.md § 12.1) |

## 7. File System Layout

### Platform Paths

| Purpose | Linux / macOS (XDG) | Windows |
|---------|---------------------|---------|
| **Config** | `$XDG_CONFIG_HOME/lasterm/` → `~/.config/lasterm/` | `%APPDATA%\lasterm\` |
| **State** (DBs, runtime, logs) | `$XDG_STATE_HOME/lasterm/` → `~/.local/state/lasterm/` | `%LOCALAPPDATA%\lasterm\` |
| **Cache** (nothing written today; a start removes the addons earlier executables extracted there, § 3.5) | `$XDG_CACHE_HOME/lasterm/` → `~/.cache/lasterm/` | `%LOCALAPPDATA%\lasterm\cache\` |
| **Agent socket** | `$XDG_RUNTIME_DIR/lasterm/agent.sock`, else `/tmp/lasterm-<uid>/agent.sock` | `\\.\pipe\lasterm-agent-<user>` |

An XDG variable is used when it holds an absolute path; otherwise the default shown above. On
Windows `APPDATA` and `LOCALAPPDATA` must be absolute paths, or the hub refuses to start, naming
the variable (`platform-dirs.ts`). The hub has no separate data directory. The desktop keeps
`hub.log` and its pinned-key store in the platform's local data directory (`dirs::data_local_dir`):
`%LOCALAPPDATA%\lasterm\` on Windows, which is the state directory, and `$XDG_DATA_HOME/lasterm/`
(`~/.local/share/lasterm/`) on Linux, where no desktop is released (§ 10.3).

### Build channels

The paths above are the release channel's, the one only the release workflow builds
(`LASTERM_CHANNEL=release`). Every other build is a development build, and wherever `lasterm`
names a directory, a pipe or a lock above, it uses `lasterm-dev` instead: `%APPDATA%\lasterm-dev\`,
`\\.\pipe\lasterm-dev-agent-<user>`, and so on (#1084). Its desktop is `app.lasterm.desktop.dev`,
named Lasterm Dev, and starts its hub with `--channel dev`, which a release hub refuses; the hub
starts its local agent with `--channel dev`. So a development build runs beside the Store install
on one account. Its configuration is the release's `config.toml` (on Windows, the Store package's
copy under `%LOCALAPPDATA%\Packages\O2CSI.Lasterm_sx7tynvv0nmw4\LocalCache\Roaming\lasterm\` when
it exists, else `%APPDATA%\lasterm\`), read only, with its own `config.toml` applied on top, key by
key in each section; its Settings changes go to its own file only, and the release file's
`[agent] socket_path` is ignored ([CONFIG_REFERENCE.md](CONFIG_REFERENCE.md)).

**Installed from the Store**, on Windows, the state directory may really be
`%LOCALAPPDATA%\Packages\O2CSI.Lasterm_sx7tynvv0nmw4\LocalCache\Local\lasterm\`: Windows puts there
what the app creates under `%LOCALAPPDATA%`, and shows it to the app alone under the usual path. A
`%LOCALAPPDATA%\lasterm` that was there before the app keeps being used. Settings › Logs shows the
real path of `logs`, and opens it.

### Directory Contents

```
Config dir (created 0700; SECURITY.md § 2.2, item 1):
├── config.toml              # User preferences (layer 2). Rewritten through config.toml.tmp when a
                             #        setting is saved, with the umask's mode. A new installation's first
                             #        start creates it, on the neutral themes (CONFIG_REFERENCE.md)
├── auth.json                # { token: "crypto-random-hex" } (0600; on Windows the profile's default ACL)
├── themes/                  # <name>.json: the bundled themes, added at each start where no file has the name,
                             #        and the ones saved from Settings
├── fonts/                   # fonts uploaded from Settings, served under /public/fonts/
├── sounds/                  # bell sounds placed there by hand, served under /public/sounds/
├── wallpapers/              # wallpapers uploaded from Settings, served under /public/wallpapers/
├── close-behavior.json      # the desktop's answer to "close or quit"
└── desktop-updates.json     # the desktop's update setting, its reminders and the last version it ran

State dir (0700):
├── hub.lock                 # the single-hub lock (`hub-lock.ts`)
├── meta.db                  # Hosts, sessions, channels, launch profiles, tokens, groups (0600)
├── meta.db-wal, meta.db-shm # 0600, as are spool.db's (STORAGE.md § 2)
├── spool.db                 # Output chunks, snapshots (0600)
├── spool.db-wal, spool.db-shm
├── logs/
│   ├── hub.jsonl            # the hub's log, with the security events (SECURITY.md § 7.1); moved
│   │                        #        to hub.jsonl.old at 10 MB
│   ├── hub-detail.*.jsonl   # detailed logging (§ 6.2), 48 MB at most (STORAGE.md § 12.3)
│   ├── agent-daemon.YYYY-MM-DD.jsonl # the local agent daemon's own log, one file per UTC day;
│   │                        #        the --log-files-kept most recent are kept (STORAGE.md § 12.1)
│   └── channels/            # made, empty, by a hub started through main.ts (§ 6.2). No hub writes
│                            #        a channel log into it
├── binaries/                # the agent binary cache (§ 3.5)
├── hub-daemon.log           # what `lasterm start --daemon` printed; moved to hub-daemon.log.old at 10 MB
├── agent-daemon.log         # what the local agent daemon printed
├── agent.identity-<hash>.json # Windows only (elsewhere beside the socket, 0600): the local agent
                             #        daemon's record of itself while it runs; one left by a daemon
                             #        that is gone goes at the next `--stop` (§ 3.2, #871)
├── agent.exit-<hash>.json   # the same place: how that daemon ended
├── cache/                   # Windows only: the cache directory of Platform Paths above
├── runtime.json             # { port, pid, started_at, instanceId, ownerToken, spki } (0600) — written on start, deleted on shutdown
├── hub-key                  # 0600 — 64 lowercase hex characters naming this hub to its agent
                             #        daemons, which keep its channels apart from other hubs' (#127).
                             #        Created on first start and never replaced: a malformed one stops
                             #        the hub, naming the file. Deleting it gives the hub a new identity
                             #        and leaves its terminals on every daemon out of its reach
                             #        (SECURITY.md § 3.6)
├── hub-tls-generated-cert.pem # 0600 — the leaf this hub generated over its own key, reused across
                             #        restarts and replaced only when it can no longer serve
└── hub-tls-key.pem          # 0600 — the durable identity. Losing it re-pairs every client; back it
                             #        up with the same care as a private key, never share it

Desktop, in the local data directory above (on Windows, the state dir):
├── hub.log                  # what the desktop's hub printed; moved to hub.log.old at 10 MB (#512)
├── identity/known_hubs.json # the pinned-key store (SECURITY.md § 4.4)
├── downloads/               # 0700: <id>.jsonl, the record of one download (§ 3.3), 0600, until it
                             #        ended and the app started again; last-folder.json, the folder
                             #        offered next
└── runtime/desktop-instance.lock # Windows; in /tmp/lasterm-<uid>/ elsewhere, beside desktop-raise.sock
```

Both TLS files are written only for a generated identity: an operator's configured pair is read
where it is and copied nowhere (`tls-identity.ts`). The TLS files, `hub-key`, `runtime.json` and
the databases are 0600 on Unix; on Windows every file here has the profile's default ACL (#200).

### runtime.json (TLS endpoint discovery)

Written at startup for CLI/UI discovery of the OS-assigned or explicitly overridden port,
and for the public-key identity serving it.

```json
{
  "pid": 12345, "port": 41237, "started_at": "2026-03-03T10:00:00Z",
  "instanceId": "…", "ownerToken": "…", "spki": "base64-DER-SPKI"
}
```

CLI and UI read this file to find the HTTPS/WSS hub and pin its key. `ownerToken`, drawn anew at
each start, is what `/api/shutdown` and `/api/quit` require (§ 3.3, #142), and `instanceId` tells
a waiting `lasterm quit` this hub from one that replaced it. The file is written 0600 to a
temporary name and renamed over the old one; on Windows a rename refused while another process
reads the file is tried again for up to 425 ms, so a reader such as `lasterm status` cannot stop
a hub from starting (#588). Deleted on clean shutdown; stale file detected via PID check.

## 8. Monorepo Structure

### 8.1 npm Naming Strategy

**Nothing here is published.** Every package is marked private, no workflow runs
`npm publish`, and the names below are workspace identifiers only.

| Package | Workspace name | Purpose |
|---------|----------|---------|
| Root | workspace root | CLI entrypoint, built from this repository |
| shared | `@lasterm/shared` | Types, codec, framing |
| hub | `@lasterm/hub` | Local daemon (imported by root CLI) |
| web | `@lasterm/web` | Vue SPA (built + served by hub) |
| desktop | `@lasterm/desktop` | Tauri desktop app |

There is no `@lasterm/agent`: the agent is the Rust crate `crates/lasterm-agent`, and no
npm package corresponds to it. The `@lasterm` scope itself is unclaimed on the registry —
what exists there is three `@termora/*` 0.0.1 placeholders published before the rename.

Root `lasterm` package is a thin CLI wrapper that depends on `@lasterm/hub`.
The built `lasterm-hub` binary launches the hub daemon. The agent is a Rust binary the hub fetches from GitHub Releases and deploys over SFTP; neither is distributed through npm.

### 8.2 Directory Layout

```
lasterm/
├── package.json             # lasterm (root CLI entrypoint)
├── pnpm-workspace.yaml
├── tsconfig.base.json       # Shared TS config (strict)
├── biome.json               # Linter/formatter config
├── docs/
│   ├── SPEC.md
│   ├── PROTOCOL.md
│   ├── STORAGE.md
│   ├── SECURITY.md
│   ├── CONFIG_REFERENCE.md
│   ├── ROADMAP.md
│   ├── decisions.md
│   └── IDEATION_BRIEF.md
├── crates/
│   ├── lasterm-agent/       # the agent (Rust binary): PTYs, vt100 screens, daemon mode
│   ├── lasterm-hub-lock/    # napi-rs addon: the single-hub lock, and the checked local agent connection
│   ├── lasterm-tls-identity/ # napi-rs addon: the hub's TLS key and certificate
│   ├── lasterm-process-lock/ # the kernel lock under the hub lock
│   └── lasterm-protected-fs/ # descriptor-relative access to protected files
├── packages/
│   ├── shared/              # @lasterm/shared — types, codec, framing
│   │   ├── package.json
│   │   └── src/
│   │       ├── index.ts     # Barrel export
│   │       ├── protocol.ts  # Message types (discriminated unions)
│   │       ├── codec.ts     # MessagePack encode/decode + snake_case↔camelCase
│   │       ├── framing.ts   # Length-prefixed frame encoder/decoder
│   │       ├── config.ts    # Config types (TerminalProfile, TabLayout) + deep merge
│   │       ├── entities.ts  # Host, Session, Channel, ChannelGroup
│   │       ├── constants.ts # Protocol version, defaults, error codes
│   │       ├── platform-dirs.ts # Where state, config and cache live (§ 7)
│   │       ├── installed-addon.ts # The single executable's addons, checked and loaded from beside it (§ 3.5)
│   │       ├── socket-path.ts # getSocketPath(override?) + probeSocket(path) for UDS
│   │       └── agent-config.ts # AgentConfig interface (daemon settings)
│   ├── hub/                 # @lasterm/hub — local daemon
│   │   ├── package.json
│   │   └── src/
│   │       ├── cli.ts       # CLI commands (start, stop, quit, host, pair, ...); the root CLI and the single executable run it
│   │       ├── main.ts      # Bare entry point: `pnpm dev`, and the daemon child outside the single executable
│   │       ├── server.ts    # HTTP + WS server (Fastify)
│   │       ├── api/         # REST route handlers
│   │       ├── ws/          # WS message handlers
│   │       ├── session/     # Session manager (local + SSH + daemon)
│   │       │   ├── lasterm-agent.ts  # LastermAgent: hub-side AgentConnection over a socket
│   │       │   ├── agent-launcher.ts # connectOrLaunch: connect, else spawn the daemon and retry
│   │       │   ├── local-agent-endpoint.ts # The local agent's endpoint, checked before the hub writes to it
│   │       │   ├── ssh-agent.ts      # SshAgent: the agent over SSH, on stdio or a daemon's socket
│   │       │   ├── remote-daemon.ts  # Whether and how a remote host keeps a daemon (#79, #600, #765)
│   │       │   ├── ssh-keepalive.ts  # The SSH keepalive every connection carries (#607)
│   │       │   ├── ssh-nodelay.ts    # Each packet sent at once (Nagle off, #873), in one write (#896)
│   │       │   ├── ssh-file-transport.ts # SFTP session, mkdir walk, stdin exec, Windows reply marker (#832)
│   │       │   └── spool-gc.ts       # Spool garbage collection (STORAGE.md § 7)
│   │       ├── files/       # A terminal's host files: local fs, SFTP, SSH commands (§ 3.3, #832)
│   │       ├── log-download/ # The logs of a machine as one ZIP (§ 6.2, #1339)
│   │       ├── transfers/   # Uploads to a terminal's host: the tree, the states, the pace (#833)
│   │       ├── ssh/         # known_hosts reader, ~/.ssh/config parser
│   │       ├── logging/     # hub.jsonl, channel logs, the security log, detailed logging (§ 6.2)
│   │       ├── storage/     # SQLite DAL (meta.db + spool.db)
│   │       │   └── migrations/
│   │       │       ├── meta/    # 021-baseline.sql, ... (STORAGE.md § 9.3)
│   │       │       └── spool/   # 001-initial.sql, ...
│   │       ├── config.ts    # Config resolver (4-layer cascade)
│   │       └── auth.ts      # Token auth + pairing
│   └── clients/
│       ├── web/             # @lasterm/web — Vue 3 SPA
│       │   ├── package.json
│       │   ├── vite.config.ts
│       │   └── src/
│       │       ├── App.vue
│       │       ├── stores/      # Pinia (hosts, sessions, channels, config)
│       │       ├── composables/ # useTerminal, useLayout, useHubUpdate, ...
│       │       ├── components/  # HostRail, ChannelSidebar, TerminalPane, ...
│       │       ├── pwa/         # The service worker and its registration (§ 3.4)
│       │       └── services/    # API client, WS client
│       └── desktop/         # @lasterm/desktop — Tauri v2
│           └── src-tauri/   # The desktop app (Rust): launches the hub, window materials
└── scripts/
    ├── build-agent.sh, build-hub.sh, build-desktop.sh (and .ps1) # Release builds
    ├── dev-start.sh, dev-stop.sh (and .ps1) # Start and stop the dev servers in the background
    └── dev/                 # Headless hub harness, desktop UI tests over CDP
```

### 8.3 Dependency Graph

```
lasterm (root CLI)
  └── @lasterm/hub
        ├── @lasterm/shared
        ├── @lasterm/web (build output embedded as static files)
        ├── node:sqlite (built into Node, through storage/sqlite.ts except the spool checkpoint worker; STORAGE.md § 2)
        ├── ssh2
        └── fastify + @fastify/websocket

crates/lasterm-agent (a Rust binary, not an npm package)
  ├── async-xpty  (PTY, pinned by git rev)
  ├── vt100       (screen model)
  └── rmp-serde   (MessagePack framing)

Note: no Node process opens a PTY. Hub launches the agent binary locally as a
detached daemon, or deploys and runs it over SSH.

@lasterm/web
  ├── @lasterm/shared (types only, tree-shaken)
  ├── vue 3
  ├── pinia
  ├── @xterm/xterm + @xterm/addon-fit + @xterm/addon-search + @xterm/addon-unicode11
  └── @msgpack/msgpack

@lasterm/desktop
  └── @lasterm/web (embedded in Tauri webview)
```

## 9. Technology Stack

| Component | Technology | Purpose |
|-----------|-----------|---------|
| Runtime | Node.js ≥ 26 LTS | Hub (the agent is a standalone Rust binary and needs no Node) |
| Language | TypeScript (strict) | All packages |
| Monorepo | pnpm workspaces | Package management |
| PTY | `async-xpty` (Rust) | Terminal spawn/resize — in the agent; no Node PTY exists |
| SSH | ssh2 | Remote connections |
| Terminal (UI) | xterm.js + addon-fit + addon-search + addon-unicode11 | Rendering; the agent's snapshot is written to it as it comes |
| Terminal (Agent) | the `vt100` crate (Rust) | Screen model |
| Codec | @msgpack/msgpack | Binary protocol framing |
| Storage | `node:sqlite`, built into Node, behind `storage/sqlite.ts` except the spool checkpoint worker (STORAGE.md § 2) | SQLite WAL persistence |
| HTTP/WS | Fastify + @fastify/websocket | REST + WS server |
| UI Framework | Vue 3 (Composition API) | Reactive UI |
| UI Build | Vite | Dev + production build |
| UI State | Pinia | Store management |
| Config parse | @iarna/toml | TOML config file |
| IDs | ulid | Sortable unique IDs |
| Desktop | Tauri v2 | The desktop app, which launches its own hub |

## 10. Cross-Cutting Concerns

### 10.1 Observability

- Structured JSON logs, one line per event
- Trace IDs: `sid:<session-id>` and `cid:<channel-id>` prefixes
- Log levels: trace, debug, info, warn, error
- Health: `GET /api/health` → `{ status, version, build }` (PROTOCOL.md § 6). The route needs no
  authentication, and the hub is planned to listen beyond loopback (#96, #193), so it reports no
  process details: no uptime, pid or start time, and no session, channel or spool figures. Anyone who
  can reach the port could otherwise learn, for example, when the hub last restarted, as after an
  update. If the hub reports that state at all, it belongs on an authenticated route, and none does
  today. A local caller reads the start time from `runtime.json`, as `lasterm status` does (#519).

### 10.2 Error Handling

- Hub: never crash on client error — log + respond ERROR message
- Agent crash: hub detects SSH close → reconnect loop
- SSH: try/catch with structured errors, retry with backoff
- Storage: WAL handles concurrency; busy_timeout for lock contention

### 10.3 Platform Support

| Platform | Hub | Agent | Desktop app |
|----------|-----|-------|-------------|
| Linux x64 | Not released; built from source (`scripts/build-hub.sh`) | Release asset | Not released |
| Linux arm64 | Not released | Release asset, for a remote host such as a Raspberry Pi | Not released |
| Windows x64 | Release asset: a zip of the executable and its native addons (§ 3.5) | Release asset | Microsoft Store (the MSIX the Store signs); the release workflow publishes no desktop installer |
| macOS | Not supported: nothing builds or tests it (#224) | Not supported | Not supported |

What a release builds is declared in `.github/build-matrix.json`. The web UI runs in any browser
that reaches the hub.

The desktop app has no updater of its own. The Microsoft Store installs and updates it;
`winget install 9P82QRJ6VDWL --source msstore` installs the same package (`docs/decisions.md`,
STORE-ONLY-DESKTOP). The Store install checks Lasterm's public Store version manifest at startup and
every 15 minutes while automatic checks are enabled. It shows the published target version and
opens the Store on request (`docs/decisions.md`, STORE-UPDATE-NOTICE).

Agent spawns PTYs for the host OS: bash/zsh (Linux), PowerShell/cmd/wsl.exe (Windows).
Hub never spawns PTYs directly — it delegates to the agent (local or remote).
