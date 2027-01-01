# Architecture Decisions

Decisions archived from workflow — newest first.

A section whose decision no longer holds, entirely or in part, says so on a **Status** line under its
heading, with a pointer to the section that replaced it. A section without one is current.

---

## DOWNLOADS-DESKTOP — the shell alone runs the desktop's folder downloads (#840, 2026-12-24)

- **One owner.** The shell holds each download, its record and every local path. The page gives a plan and orders, and shows what it is told: a reload loses nothing, and a page can never name a place on this computer.
- **Recorded first, then done.** A name, a removal or an order is in the record before it happens, so a kill at any moment leaves something the next start can read. The same code applies a change now and when the record is read again.
- **A file is known by its id.** Its name, size and time can be another file's. What is removed, cut or replaced is the very file the app created or the person was shown.
- **Never replaced by a race.** A name is taken by a step that refuses a taken one. Two downloads take their names one after the other, each once the other's result is recorded.
- **Nothing starts by itself after a restart.** A download comes back interrupted and waits for Resume.

---

## HUB-LOG-DETAIL — detailed logging is switched per machine, and ends by itself (#1339, 2026-12-23)

- **The hub alone decides.** It keeps each machine's end in `meta.db`, tells the agents, and answers the page. An agent applies the last request; the page holds no state.
- **24 hours, for good.** A machine left on would fill 48 MB again and again for nobody. The end is judged at each line, and one found past stays past, whatever the clock says later.
- **By hand keeps working.** `[logging] level = "debug"` or `"trace"` in `config.toml` turns every machine on without an end, as it did for the whole log. Its lines go to the detail's own files rather than to `hub.jsonl`, whose 10 MB they could push the security events out of. "Off everywhere" edits the file, since the next start would otherwise turn everything on again.
- **Launched agents get `info`.** An agent keeps the level it was launched with for days: detail reaches it by LOG_DETAIL alone, which ends.
- **A line per machine or none.** Each line about a remote host has its `hostId`, so that one host's log can be taken out of the file without another's.
- **Stored first, applied after.** A switch whose state cannot be stored changes nothing. An end that cannot be stored still ends.
- **Any client may switch it.** One that authenticates can already open a terminal on the same machines.
- **One page, no reminder elsewhere.** Settings › Logs shows one switch per machine, with its exact end, and nothing outside it says that detail is on. It holds nothing a terminal shows, and ends by itself, unless `config.toml` asked for it: the page then says that there is no end.
- **The folder is the real one.** Windows keeps what a Store app creates under AppData in its package's folder, which File Explorer does not see under the usual path. The hub answers its folder's real path, and the desktop opens the one it works out itself, with no path from the page: a remote machine's text can never be opened.

## AGENT-LOG-DETAIL — a hub turns an agent's detailed logging on without restarting it (#1339, 2026-12-22)

- **A message, not a launch option.** An agent holds terminals, and restarting one to change its log level ends them. LOG_DETAIL (PROTOCOL.md § 3.23) changes it while it runs.
- **It ends by itself.** Each request says how long it holds, 24 hours at most, so an agent whose hub is gone stops. The hub that wants more says it again.
- **Its own files, its own lines.** The usual log keeps its level, its files and their bound. The detail has 48 MB per folder, bounded in bytes over every agent writing there, since agents on stdio come and go. Its lines are built from what may be written rather than filtered from the usual ones, which carry the texts other programs send.
- **Typing leaves no measure.** One line in 10 seconds per terminal, with no number: even a count per 10 seconds would tell how fast someone types.
- **A terminal never waits for it.** Lines go through a bounded queue to a thread of their own; when it is full, or the disk refuses, they are lost and the usual log says so once.


## EXPLORER-OPEN-IN — File Explorer's "Open in lasterm" opens a local terminal (#1236, #1237)

- **Where.** The installed x64 package registers "Open in lasterm" in Windows 11's compact menu for folders, folder backgrounds and, from Windows 11 22H2, fixed and removable drive roots. The drive verb uses its own COM class via `desktop10:ItemType`. Earlier Explorer versions retain the `desktop5` folder registrations. Both classes run in the package's STA COM surrogate. The title follows the Windows display language. An unavailable drive may still be offered and shows a refusal when clicked. The selected-drive action requires a selection, while a folder background uses the view's location. Mapped network and optical drive roots are excluded from the drive verb. Two packages of different identities installed side by side are unsupported because they register the same CLSIDs.
- **Menu.** Settings › Global › Desktop controls visibility for the installed package and current Windows user. It defaults to visible. The same package stores up to twelve local profile IDs and display names, with its saved default first. The desktop publishes after an authenticated local-host read, initially and after hub-confirmed profile changes and reconnects. A failed refresh preserves the previous list. Explorer uses that list with the app closed. With a usable list it offers the saved names, including the saved default by name. With an empty or unusable list it offers one direct action that chooses the current default on launch.
- **The command.** The package's surrogate loads the `IExplorerCommand` in `crates/lasterm-explorer-command`. The folder action uses the first selected item or the folder shown by the view for a background click. The folder must be a filesystem directory, and its path must satisfy the drive-letter rule in `rule::lexically_acceptable`. The rule accepts at most 258 UTF-16 units and rejects U+0000 through U+001F, U+007F, `${`, repeated backslashes and UNC paths. The selected-drive action checks the drive type before offering the command. `Invoke` starts the package's `lasterm-desktop.exe` without waiting. The unnamed folder action passes `--open-folder <path>`.
- **The desktop.** `--open-folder` takes exactly one path; anything else with it, or a path that fails the same rule or names no existing directory, ends the process with code 2 before anything starts. With the instance lock free, the process is the primary and queues the folder. Otherwise it sends `open-v1 <path>\n` on the raise endpoint for up to 20 s (the hub's 15 s start and a margin), after checking that the pipe's server runs as its own user, and never sends a request it has written in full twice. `ok` ends it; `error`, or no confirmation within 10 s of the write, shows a dialog saying so: a reply read after that deadline is no confirmation. Nothing waits between the write and the reply's read. The window reached is the one a second start reaches today: the instance holding the instance lock of this build's channel (a release build's, or a development build's under `lasterm-dev`).
- **The primary.** It refuses a folder that fails the rule, once a quit or restart is decided (until it is abandoned; one the uploads defer counts while it waits), and when 16 folders wait. It raises its window and accepts only when the window is then visible and not minimized; then it queues the folder, tells the page with `open-folder-requested`, and again every 2 s while folders wait.
- **Named and drive requests.** Explorer uses `--open-drive <root> [id]` for a selected drive and `--open-folder-profile <path> <id>` for a named folder action. The existing pipe carries named selections in `open-profile-v1 <id> <path>\n`. The ID travels with the directory through the queue and a pending terminal's Retry. At spawn resolution the hub requires a local host and the exact still-eligible profile, with its existing launch options and the selected initial directory. A stale or inadmissible choice produces a refusal instead of starting another shell.
- **The page.** It takes the queue with one token per batch, kept in `sessionStorage` until the batch is processed. The desktop returns a call's batch again for its last token, so a reload or lost reply can recover it. The page waits for a usable host list and UI preferences and opens a pending tab on the first local host. The spawn carries the requested directory and the local-only flag. An unnamed request uses the host's current default profile or the agent's default shell. With no local host, the page gives a refusal. A folder waiting at startup takes priority over the local host's welcome and default tabs.
- **Not covered.** An elevated Explorer or Lasterm; a packaged and an unpackaged Lasterm of the same channel running together (which receives the folder is not decided); the local host converted to SSH, or back, while a folder's SPAWN is in flight.


## STORE-UPDATE-NOTICE — the Store desktop app tells its user about a new version and opens the Store; the Store installs (#1214, 2026-11-26)

- **Which builds.** A release build whose package is `O2CSI.Lasterm_sx7tynvv0nmw4` and is signed by the Store is eligible. A development build can use a fixture named by `LASTERM_DEV_STORE_UPDATE`, which a release build ignores.
- **Checks.** At startup, every 15 minutes while enabled, and on **Check for updates**, the desktop reads Lasterm's public `store-version.json` over HTTPS. The publication workflow writes it from the public Store catalog, which needs no credentials. It reads the United States market, and every client gets that answer: the version of the one x64 package offered on Windows, or none when the catalog still lists the product but no longer offers it there. Any other answer, a missing product included, leaves the file as it is, and the desktop drops a file once it is 48 hours old. It reports the published target independently of when the Store offers that package on this computer. The desktop does not enumerate device offers or add entries to the Store queue.
- **The setting**, Settings › Desktop › Updates: **Notify me** (default), **Leave updates to the Microsoft Store**, or **Don't check automatically**. The last option skips launch and scheduled checks, and leaves the explicit button available. The mode, snooze, notice acknowledgements and last version run live in `desktop-updates.json`. A file that cannot be read behaves as **Notify me** and is rewritten only when the user changes the mode.
- **The dialog** shows the installed and published versions, and offers Update now, See what's new, Always update and Later. When Lasterm opens the dialog automatically, Later snoozes the current target for 24 hours, across restarts. From Settings, Later closes the dialog. A different target or confirmed withdrawal clears its temporary state. Unconfirmed or expired information cannot admit a Store launch.
- **Update now** asks for confirmation before opening the Store updates page (`ms-windows-store://downloadsandupdates`) and requesting the normal quit flow. **What's new** opens Lasterm's Store page. The Store owns installation, including automatic updates governed by its own settings. #1216 covers installing from inside Lasterm.
- **Leave updates to the Microsoft Store** uses Windows's silent-install capability as a fallback signal. If the capability is true, the app stays quiet except for a reminder after seven days. The reminder describes the publication and directs the user to Settings.
- **After an update**, a notice names the version now running, with What's new; the version is recorded once the user closes the notice or its What's new opens, so a notice not yet dealt with comes back at the next start.
- Supersedes the fourth bullet of DESKTOP-UPDATES (a notice may come later): the notice exists, and the desktop still ships no updater of its own.

---

## REMOTE-STOP-LEFT — a stop counts once the daemon says it took it, and an agent left on a host is reached without starting one (#700, #701, 2026-11-21)

- A daemon that takes a STOP says STOP_ACCEPTED before its end of stream, under the capability `stop-accepted`, and its shutdown waits up to 2 seconds for its connections' writes. A close after STOP without it is not a stop: the link may have dropped first, and the hub handles it as a dropped link. Agents released before it never send it, and their close is still read as the stop: they are the agents Replace and the retirement exist to stop, and refusing their close would make every first Replace after the upgrade say "not confirmed".
- No request id on STOP: one stop runs per host at a time (ONE-STOP-PER-HOST). A STOP still queued on a connection a newer one of the same hub displaced is dropped.
- "Keep the agent left here and connect", on an SSH host stored No or unset whose OS is known, reaches a daemon already running and nothing else: no deploy, no launch, no stdio. Once the daemon has said what it holds, the host is stored Yes, so that every later path (reconnect, attach, restoration, expiry) treats it as the Yes host it now is; the person stops it with "Stop keeping an agent here", a second gesture. Rejected: a daemon-only mode on a host left at No, which every path reading the setting would break; one chained gesture, which needs a completion signal and a one-shot intent; VS Code's way, a kill over SSH that counts nothing.
- Stops decided on a remote daemon read its own list, kept from its adoption: none while the list is missing; none from a host record while the daemon holds a live terminal another record tracks (refused, not counted); stop-keeping counts the terminals this hub shows as ended that the daemon still holds, and Replace, which counts nothing, refuses them; the retirement stops only a daemon holding nothing besides what its adoption destroyed. Stop-keeping also waits for a terminal start or Restart in flight.
- Not done: terminals a hub restart marked ended on a No host are not revived when the daemon reports them; a daemon without `hub-identity` (v0.12.0) gets nothing more than Connect gave it.

---

## HOST-DELETE — deleting a host ends its terminals once the person was told how many (#910, 2026-11-09)

- **Refuse, count, force.** DELETE host accepts `force=true|false`. Admission is synchronous:
  absent host (404), invalid force (400), quitting, stopping, an acquisition, terminal start or
  local daemon attach, uploads counted by `transfersOn(hostId)`, then non-dead tracked terminals
  (409). That upload count is Disconnect's: a start being prepared, or an upload with an operation
  in flight, folders being created, or a source present and files queued, sending or verifying.
  An upload whose remaining files only wait on a conflict answer is not counted; its rows are
  deleted with the host. No force overrides `TRANSFERS_RUNNING`: the upload preparation cannot
  be interrupted. This is the exception to UPLOADS' "every gesture that closes a connection …
  take force".
- **What the count means.** `terminals` counts this hub's tracked, non-dead terminals for the
  host. `unreachable`, omitted at zero, equals that count when no agent is connected. They may
  still run: the previous connection's transport and the host's current daemon setting need not
  agree. An SSH host can be connected first, which may reach them. A forced retry acts on what
  exists then; consent is not bound to the earlier number.
- **One synchronous stretch.** Hold `stoppingAgents` in a `finally`; destroy each counted
  channel (DESTROY if connected, broadcast killed under its own session, untrack and forget);
  cancel reconnect timers and attempts; release and close the agent and close the session;
  forget any remaining channels even without a session; delete dependent rows and the host in
  a transaction. Drop the host's passphrase, elevation passwords and trusted binary hash, log
  ids and counts, announce hosts, answer 204. An outstanding bastion answer still reaches its
  target connection but is not cached under a host whose row is gone.
- **Delivery is not confirmed.** DESTROY is written, then the connection closes in the same
  turn. Back-pressure may leave it queued and the close discards it; an agent unable to carry
  it out keeps its terminal. Stdio EOF makes the agent try `destroy_all`, reporting a shell it
  cannot stop. A daemon's leftover runs until it stops or a later connection of this hub to
  that daemon reports it and the hub DESTROYs the unknown terminal. Reaching it requires a
  host entry, for example the machine added again; deletion removed the old one. A daemon
  holding terminals exits only with no terminal and no hub. Nothing is sent to unreachable
  terminals. These caveats also apply to session deletion, which now sends DESTROY first.
- **Late work.** Every SPAWN send checks the host row. Reconnect SPAWN callbacks act only for
  the same tracked channel object and the host's current agent; stale callbacks settle silently.
  Snapshots of forgotten channels write neither spool nor cache index. The dialog first reads
  the hub's count, then asks for the exact label; requests are bound to that opening and host.
  CLI `host remove --force` deliberately sends consent directly.
- **Prior art, read 2026-11-09 for the frozen #910 spec.** [Data] Docker API 1.57 refuses a
  running container with 409 and force kills/removes it ([Moby API](https://github.com/moby/moby/blob/master/api/swagger.yaml),
  [docker rm](https://docs.docker.com/reference/cli/docker/container/rm/)). [Data] Zellij 0.45.1
  (2026-08-28) refuses active session deletion unless forced, then kills and deletes
  ([sessions.rs](https://github.com/zellij-org/zellij/blob/v0.45.1/zellij-utils/src/sessions.rs)).
  [Data] Coder v2.39 destroys resources on delete and keeps leaving resources behind under its
  own `--orphan` ([CLI](https://coder.com/docs/reference/cli/delete)); its v2.38.6 UI
  (2026-11-03) asks for the workspace name. Lasterm uses one force to ask reachable terminals
  to end and leave unreachable ones after the 409 counted and named them.
  [Data] Kubernetes documents asynchronous namespace termination and unreachable pods
  ([namespaces](https://kubernetes.io/docs/tasks/administer-cluster/namespaces/), 2026-07-18;
  [pod lifecycle](https://kubernetes.io/docs/concepts/workloads/pods/pod-lifecycle/), 2026-10-29).
  [Opinion] Refusing with a count and forcing after consent fits an object that owns runtime
  state. [Data] Deleting a launcher in [Tabby v1.0.238](https://github.com/Eugeny/tabby/blob/v1.0.238/tabby-core/src/services/profiles.service.ts)
  (2026-10-07) or [Windows Terminal](https://github.com/microsoft/terminal/blob/main/src/cascadia/TerminalApp/TerminalPaneContent.cpp)
  (main, read 2026-11-09) leaves tabs alive.
  [Data] [Proxmox Qemu.pm](https://git.proxmox.com/?p=qemu-server.git;a=blob;f=PVE/API2/Qemu.pm)
  (2026-10-29) refuses running VMs and asks for the VMID; offline behavior: DATA GAP.
  Termius, MobaXterm, Royal TS and SecureCRT offline behavior: DATA GAP. Termius confirmation
  evidence ([changelog](https://docs.termius.com/), 4.0.18, 2019-02-20) is over 18 months old.

---

## SPOOL-CHECKPOINTER — spool WAL checkpoints run on a worker thread (#786, 2026-11-09)

- **Measured cause.** On Windows 11, Node 24.22.0 and SQLite 3.53.4, a 1.6 GB spool's
  200 MB flood of 256 KiB chunks hit the 2,000-page automatic checkpoint 28–29 times per
  run, holding commits for 40–470 ms. The GC pass had gaps of 220–439 ms. These are the
  #786 design measurements, not a claim about every platform or disk.
- **One connection on a worker, PASSIVE only.** After migrations succeed, the file-backed
  spool gets a CommonJS source-string worker (`eval: true`), which works without another
  file in the single executable. It opens the same path with `node:sqlite`, sets synchronous
  NORMAL, and pauses 1,000 ms before every PASSIVE checkpoint, closing in a `finally`.
  This source is the one exception to NODE-SQLITE's adapter boundary and must move with its
  API at a Node bump. `:memory:` gets no worker; meta.db is unchanged.
- **65,536 frames, not zero or 16,384.** A worker without a threshold cannot make the WAL
  rewind while writes keep landing. At 16,384, prototype threshold crossings held commits
  for 570–720 ms. At 65,536 with the one-second pause and 8 MiB journal size limit, the
  measured flood had one commit ≥20 ms per run and a WAL below 230 MB; the GC's maximum
  gap was 135 ms. The threshold is about 257.5 MiB, not a hard bound: the automatic
  checkpoint is PASSIVE and may find the checkpoint lock busy, and a transaction can pass it.
- **Pause and retained file size.** Checkpointing every 20 ms worsened paced commits; a
  one-second pause reduced that contention. `journal_size_limit = 8388608` truncates the
  WAL at its next rewind, rather than retaining a flood's high-water size. The header sync
  and truncation stay on the hub's thread: at one commit a second the prototype median
  rose from about 0.8 ms to 1.8–2.7 ms, with none ≥20 ms. Residual gaps up to about 135 ms
  are outside this fix.
- **Failure and teardown.** Creation failure, error or unsolicited exit restores 2,000
  frames and reports once without a path; there is no retry. Stop refs and wakes the
  worker and awaits its exit. All database closes share one promise: the worker's exit is
  awaited first, then meta.db and spool.db get their TRUNCATE-and-close in one synchronous
  stretch, so no callback ever runs with one database closed and the other open. The first
  checkpoint error is reported only after both closes are attempted. Shutdown's existing timeout and a failed start's `STARTUP_UNWIND_TIMEOUT_MS`
  (10 seconds, after a separate wait of the same length for the server) bound only the
  asynchronous waits, including the wait for the worker. A checkpoint already running does
  not stop at the bound, whether the worker's last one or the final synchronous TRUNCATE on
  the hub's thread. Timers cannot run during synchronous checkpoints or closes, so a late
  close can still end in exit 0 without a timeout warning. If shutdown's timeout fires, the
  hub requests exit 1; `process.exit` waits for a running worker checkpoint to return, so the
  process can outlive the bound. The failed-start unwind rethrows the original error after its
  wait. When logging is on (the `main.ts` entry), an expired failed-start database wait writes a
  warning to `hub.jsonl`. Databases left unclosed rely on WAL recovery at the next start.

---

## HUB-ADDONS-BESIDE — the hub's native addons are installed beside its executable, checked against digests it embeds (#889, 2026-11-07)

- **Beside the executable, never extracted.** The single executable embedded `lasterm_hub_lock.node`
  and `lasterm_tls_identity.node` and wrote them to a per-version cache directory at startup, because
  an OS loader maps a library only from a file. Each version thus wrote new executables at runtime,
  which antivirus software inspects, outside the package the Store signs, into a directory that had to
  be checked, versioned and cleaned. They now ship in the executable's directory and are loaded from
  there (SPEC.md § 3.5).
- **The digests are embedded, the addons are not.** The build copies each addon beside the executable
  and records its size and SHA-256 in `addons.json`, a SEA asset: changing that record means changing
  the executable. A missing or different addon stops the start, naming the file. Loading follows the
  cache's rules: one open, the digest read through that descriptor, and on Linux the load through
  `/proc/self/fd/N`, so there is no check-then-load race (SECURITY.md § 4.5).
- **The install directory is trusted as far as the executable, not walked.** The cache's chain walk
  existed because the hub wrote into a directory others might share. Whoever can change the
  executable's directory can replace the executable, so that walk would add nothing. On POSIX the file
  itself must be writable by nobody who cannot write the executable. On Windows the race between the
  check and LoadLibrary remains, narrowed as before: it is open only to an account able to change the
  install directory, which under `Program Files\WindowsApps` no user account can.
- **The digest survives an Authenticode signature, and only that.** The Store signs the executables of
  a package it ingests (#718); if it signs the addons, their bytes change. A PE file's digest reads the
  CheckSum and the certificate directory entry as zeros, and the file may carry, past its recorded
  size, only a certificate table that ends it, after at most 7 zero bytes of padding. Rejected: plain
  SHA-256 of the whole file, which a Store signature would turn into a hub that never starts.
- **Desktop: Tauri resources, and the MSIX root.** `bundle.resources` maps each addon to its own name,
  so Tauri copies it beside the executables in the build output and the installers; `pack-msix.ps1`
  stages it at the package root beside `lasterm-hub.exe`, where the sidecar's `process.execPath`
  points. Tauri resolves resources at compile time, so every desktop crate build needs the files, or
  empty placeholders for clippy and the tests, as for the sidecars.
- **Standalone hub: a zip.** The release published `lasterm-hub-x86_64-pc-windows-msvc.exe` alone; it
  now publishes `lasterm-hub-x86_64-pc-windows-msvc.zip`, the executable and its two addons, which
  `release-assets.ts` writes with Node's zlib in the job that may not install anything. Nothing reads the
  single file: the hub fetches agents only, `SHA256SUMS` lists agents only, the desktop bundles its own
  hub, and a standalone hub already needs the agent beside it for local terminals. A remote hub paired
  from another machine (#193) does not exist yet; when it does, it runs from the zip as well.
  Rejected: the addons as separate release assets, which must keep exact names beside the executable
  and would collide across platforms.
- **The old cache goes.** A start of the single executable, after the hub lock, removes what earlier
  versions extracted: only regular files with an addon's name or its temporary's, in directories reached
  without a link and named like a version and a platform, and directories only when empty, up to
  `addons`.
- **The extraction code goes too.** With better-sqlite3 gone (NODE-SQLITE), nothing is extracted
  any more. The cache extractor, its directory-chain walk and runtime-directory fallback, and their
  specs are removed; `@lasterm/shared`'s `sea-addon-loader.ts` keeps `detectSea` alone.

---

## NODE-SQLITE — the hub's SQLite is node:sqlite, behind one adapter (#893, #146, 2026-11-07)

- **node:sqlite, rather than better-sqlite3 13 or a crate of our own.** It is compiled into the
  Node the executable embeds: no addon, no prebuild, nothing to extract, no ABI to match.
  better-sqlite3 13 moved to Node-API and closed the abort of #883 as well, but kept an embedded
  addon, its extraction and a binding shim in the executable's bundle. A napi-rs and rusqlite crate
  would have been a fifth crate to build, still an extracted addon, and a SQLite of our own to keep
  up to date. #146 framed the same choice before the abort was known; this settles it.
- **Behind one adapter that keeps better-sqlite3's contract** (`storage/sqlite.ts`, STORAGE.md
  § 2). The DAL was not rewritten: its 149 `prepare` sites run as they did. The adapter refuses a
  parameter left out, which `node:sqlite` would bind as NULL, maps `undefined` to NULL, refuses
  booleans and objects, returns plain rows and Buffer BLOBs, and names the result code of an SQLite
  error in `code`. The only exception is SPOOL-CHECKPOINTER's CommonJS worker source,
  which opens, sets synchronous NORMAL, checkpoints and closes; update it too when the API moves.
- **A release candidate, held by the Node pin.** `node:sqlite` is at Stability 1.2, and changes
  still land in minor releases: booleans bind since 24.21, `undefined` binds NULL from 26.10,
  `DatabaseSync` is renamed `Database` in 26.11. The hub runs one exact Node, so a change arrives
  only with a bump, and `storage/sqlite.spec.ts` pins each behaviour the adapter relies on. A Node
  bump runs that spec first.
- **The same files, no migration.** Both are stock SQLite on the same default VFS. While both were
  in the repository a spec checked it both ways, each library in its own process, a crash that left
  the WAL behind included (#898): every profile an earlier hub wrote opens unchanged, and reverting
  the switch would have kept every profile too.
- **What it costs.** Writes, the spool's hot path, are on par; wide multi-row reads take about
  0.05 ms more (the study's measurements, #893). A SQLite fix now arrives with a Node release, which
  the executable needs for its own fixes anyway.
- **What went with better-sqlite3:** the executable's SQLite prelude and binding shim, the embedded
  `better_sqlite3.node` and its extraction at every start, the garbage-collector churn of #887 (no
  addon is left for it to test), and its `allowBuilds` entry.
- **The fallback was better-sqlite3 13**, had the adapter met a behaviour it could not keep. It met
  none.

---

## KEY-AGENT-SIGNER — on key auth, the SSH agent signs when it holds the configured key (#876, 2026-11-06)

- **On by default, with no setting.** OpenSSH uses the agent's copy of an `IdentityFile` key and
  has no switch for it beyond `IdentityAgent none` or an empty `SSH_AUTH_SOCK`. The identity the
  server sees does not change, and the agent is already the user's own. A setting can come later if
  someone needs one.
- **Only a key that needs a passphrase.** The point is the passphrase asked after every hub
  restart. A key that needs none is signed from its file as before: nothing would be spared, and
  falling back to the file after an agent refused (an `ssh-add -c` confirmation declined) would
  override the agent's answer.
- **The matching key alone, as `IdentitiesOnly yes`.** A wrapper around ssh2's agent
  (`ConfiguredKeyAgent`, a `BaseAgent`) lists only the configured key and signs with nothing else.
  Agent auth's way of offering every key would change who logs in and spend `MaxAuthTries`.
- **The public half without the passphrase:** an `openssh-key-v1` file's own public section first,
  which is in clear and cannot disagree with the private key beside it, then `<key>.pub`, which can
  be stale. A legacy PEM key without `.pub` cannot be matched and keeps its prompt.
- **Asked before dialling, bounded at 3 s.** Whether the passphrase is needed must be known before
  the connection, since it is asked before anything is dialled (SECURITY.md § 3.3c). An agent that
  does not list its keys in time is left out.
- **The fallback is a new connection, not an authentication method after the agent's.** An agent
  that is gone, no longer holds the key or refuses to sign ends that connection
  (`AgentSignerFailedError`); it is closed, the passphrase asked for, and the host dialled again
  with the file, as a refused password is (#815). Within the same connection the person's answer
  would race ssh2's handshake bound (`readyTimeout`, 20 s, 10 s for a connection test) while the
  server waits. `AskAgainError` is now the base of both retries, so every dialler (session, jump,
  connection test) handles them in one place.
- **`IdentityAgent none` is honoured** for the host's `ssh_config_host`: the first value of a part
  of `~/.ssh/config` that applies, as ssh(1) resolves it. `Match` blocks are not evaluated and
  `Include` is not followed, as the import follows none. Any other value changes nothing: the agent
  is still the one `SSH_AUTH_SOCK` or the Windows pipe names.
- **Nothing is written to the agent**, and the security log's `ssh.connect` says `signer: "agent"`
  or `"file"` on key auth, without key material or fingerprint.
- **Specs never reach the developer's agent.** The hub setup file points `SSH_AUTH_SOCK` at an agent
  that does not exist, which on Windows also keeps the OpenSSH pipe out; the specs of this change
  run a fake agent of their own.

## HUB-NODE-ORCHESTRATOR — the hub stays in Node and orchestrates; what is critical moves to Rust behind Node-API, as the need arises (2026-11-06)

**Status:** holds. Its SQLite candidate was settled without a crate: SQLite is node:sqlite, see
NODE-SQLITE (#893).

- **No rewrite of the hub in Rust now.** The hub is large: Fastify REST and WebSocket, the ssh2
  client with SFTP and its Win32-OpenSSH particulars, transfers, the config cascade, migrations,
  auth and pairing. About 6,400 TypeScript tests are written against it, and `@lasterm/shared`
  gives the web client the same protocol types. A rewrite would freeze the product for months
  right after its Store launch, for no problem measured today.
- **Node orchestrates; Rust does what is critical.** The agent is Rust. The hub already reaches
  for Rust where Node is weak at system work: `lasterm-hub-lock`, `lasterm-tls-identity`,
  `lasterm-process-lock` and `lasterm-protected-fs`, through napi-rs. That is the direction. A
  subsystem moves to a Rust crate when Node becomes a measured problem there, not before:
  throughput, latency, footprint, a system API, or a packaging risk. SQLite is the next candidate
  (#883, and the study of `node:sqlite` against a rusqlite crate).
- **Native code goes through Node-API only.** It must be napi-rs, or anything else on Node-API's
  stable ABI. A dependency whose addon uses Node's C++ `ObjectWrap` API is a liability: compiled
  with Node ≥ 24.19 headers, it can abort the process on GC (#868, #883, nodejs/node#65446).
- **Not a dead end.** Each step keeps a full move possible later:
  - The protocol is the contract (PROTOCOL.md). Tests that drive the hub through REST, WebSocket
    and the agent protocol are the ones a reimplementation would have to pass, so behaviour is
    tested there rather than through TypeScript internals wherever possible.
  - A Rust crate owns its logic whole, not a thin binding around TypeScript decisions, so a Rust hub
    could use it as it is.
- **What reopens the question.** Any one of these, measured, reopens it. The outcome is recorded
  here.
  - **Performance:** a throughput, latency or memory target the hub cannot meet in Node, for example
    upload throughput or keystroke latency once their known causes are fixed (#873).
  - **A hub without Node:** an ARM or headless hub where Node's footprint or startup matters.
  - **Packaging:** recurring trouble with the single executable and its native addons (extraction,
    antivirus, ABI drift).
  - **Weight:** the share of the hub's hot paths already in Rust passing roughly half, when the Node
    layer becomes glue more than logic.

## STALE-AGENT-RECORD — a stop that finds no agent running succeeds, and clears a record whose process is gone (#871, 2026-11-06)

- **A record whose process is gone is stale, not a failed stop.** A crash, a kill or a Windows
  `--stop` (which terminates the daemon) leaves the daemon's live record behind.
  `--stop` used to answer such a record `record does not match a live process`, exit 1, so every
  later quit with no local terminal opened reported "Agent Stop Not Confirmed". It now answers
  `not running`, exit 0, and removes the record (SPEC.md § 3.2).
- **Only the system's word that the process ended removes a record:** a process reference that
  cannot be opened for that pid, or one that reports the process exited. A live process at the
  recorded pid that does not match (a reused pid, another executable) keeps the record and stays a
  failure: a fingerprint that disagrees does not say which side is wrong. Removing a record signals
  nothing, so a wrong removal can only make a later stop refuse with `no record`; and only a record
  still naming that identity goes, so one a new daemon published meanwhile stays.
- **What `--stop` stopped loses its record too.** On Windows the daemon cannot remove its own, and a
  reuse of its pid would later turn it into a mismatch.
- **No record is success only when nothing listens.** Once stale records go, the next quit finds
  none; `no record` used to fail that quit too, and already failed every quit after a clean one on
  Linux, where the daemon removes its record as it exits. The stopper now asks the endpoint: nothing
  there is `not running`, exit 0; something there is `no record`, exit 1, which is in practice a
  daemon between listening and publishing its record. A Unix socket is asked by connecting, as the
  daemon's own bind does; a named pipe with `WaitNamedPipeW`, which connects to nothing. A daemon
  started but not yet listening is not seen: after its latch the hub starts none, but one it
  started just before can still be starting.
- **The hub goes by the exit status, and words its answer by the line.** `/api/quit` answers 200
  either way, with "Local agent stopped" or "No local agent was running". The remote callers of
  `--stop` (stop-keeping, Replace) count both as the daemon being gone.

## UPLOAD-RESUME-CLIENT — a resume after a restart starts from a click, checks every file, and asks before resending a changed one (#837, 2026-11-06)

- **The click asks, and nothing else does.** This is about files read again from kept handles; a page
  that stayed open while the hub restarted joins by itself what it was sending from a drop
  (PROTOCOL.md § 4.19). After a restart a handle read back from IndexedDB is in
  the "prompt" state, and `requestPermission` needs the user activation of a click; in WebView2,
  `queryPermission` answers "prompt" even when a saved grant lets `requestPermission` through at
  once. So Resume asks every kept root inside its click, before anything is awaited, and never
  decides beforehand. There is no "resume on start" setting: it could not read a file without the
  click, nor reach a host without asking a passphrase out of nowhere.
- **The wait is bounded at 15 s**, not the 3 s of a drop: a browser asks its own question for a
  restored handle, which takes its user a moment, and the desktop answers at once (UPLOADS-DESKTOP).
  Past it, the row falls back to a drop, which joins the upload, rather than hanging.
- **A file is checked before any byte moves, and a changed one is never sent silently.** A handle
  follows the path, not the file, so its size and `lastModified` are compared with the version
  the hub is receiving, or with what was kept when the hub gives no date.
  A gone or unreadable file is left out and said. A changed one waits for "Send again from the
  start" or "Skip", and the upload's resume with it; the other uploads of a Resume all go on.
  Sending it again needs the hub to take its new size and time: `TRANSFER_RESUME` gained `files`,
  which skips a file with its reason or restarts it from its first byte as it is now. Cancelling and
  retrying it would have kept the old size, which the hub's size check then fails. A file that
  changed is not appended to from the old offset either: its first bytes may be what changed.
- **Which device may resume is the hub's to say.** STATE_SYNC and the upload list now say, for the
  window's own credential, whether it started the upload (`from_this_device`), and name the other
  device otherwise (`device_label`). The web client does not know its own token's id, and comparing
  labels would not tell two devices with the same one apart.
- **Stale handles are swept late.** Handles of an upload the hub no longer lists are removed only
  7 days after it started: a window may drive another hub than the one it started an upload on, and
  that upload's handles must survive the visit.

---

## UPLOADS-DESKTOP — quitting asks while uploads run, and the shell grants file access to its own page (#837, 2026-11-06)

- **The shell answers WebView2's file-access request, for its own page only.** Resuming an upload
  after a restart calls `requestPermission` on a handle read back from IndexedDB. WebView2 raises
  `PermissionRequested` for it and shows no prompt: unanswered, the promise stays pending for ever
  (WebView2 156). Tauri's `Builder::on_permission_request` answers **Allow** for
  `PermissionKind::FileSystemAccess` when the webview's document has the app's origin, as the
  navigation boundary reads it (`http://tauri.localhost`, and Vite's in a development build only),
  and the default for every other kind and document. The handler is given the webview, not the
  frame that asks; the page's CSP loads no frame, so the document asking is the window's own.
  - Safe because the page holds handles only to what the user dropped or picked, and
    `requestPermission` still needs the click that resumes.
  - The trade-offs, accepted: WebView2 asks `FILE_READ_WRITE` even for a read, so the grant is
    read-write although the page never writes a local file; and WebView2 keeps the grant in the
    app's profile, so later requests for that handle are granted without reaching the handler,
    still after a click.
- **The page reports, the shell decides.** The page sends its uploads on every change
  (`set_uploads_in_progress`, async per #824), counted from 1 per document so that calls run out of
  order cannot leave a stale count; the rules are plain state in `src-tauri/src/uploads.rs`, tested
  without a window. While the page reports nothing,
  every quit and the tray are as before.
- **The question is native.** Quitting is the shell's, and the page may be hidden or stuck when it
  is asked; the other quit question ("other clients connected") is native too. Every quit path goes
  through `request_app_quit`, which brings the window back and asks: Quit and resume later (first
  and default, Esc cancels), Quit when finished, Cancel. A close under "Keep running in tray" only
  hides, so it asks nothing. The background restart asks the same, and its "when finished" keeps the
  window on screen.
- **Showing the window does not cancel a waiting quit.** Opening it to watch the uploads must not
  undo the choice; the page there says "Lasterm will quit when these uploads end · Cancel", and the
  tray has Cancel quit when finished while one waits.
- **A notice, not a toast, for an answer the quit waits on.** One native message per upload that
  starts waiting while the window is hidden, "Show Lasterm / Later", one on screen at a time. A
  Windows toast goes out under an AppUserModelID: the Store package's is its package family's,
  while `tauri-plugin-notification` names `app.lasterm.desktop`, which the package does not declare,
  and whether its toast shows there was not checked. A message always shows, and needs no new
  dependency.
- **The tray's text** changes at most once a second, only when it differs, and is the menu's first
  line too, since Linux shows no tray tooltips. The menu gains lines only while uploads run.

---

## UPLOAD-RESUME — uploads kept in meta.db, resumed only when a window asks (#860, 2026-11-06)

- **meta.db, not a file of its own.** Two tables, `transfers` and `transfer_items`, added by an
  additive migration (026): a downgraded hub opens the database as one ahead of its migrations and
  never names them, and the host cascade removes an upload with its host. No CHECK on states or
  kinds, so that a later one needs no table rebuild. The terminal is not a reference:
  an upload outlives it, and a purged terminal must not take a resumable upload with it.
- **What is written, and how often.** A state change at once, batched per turn in one transaction;
  a file's acknowledged prefix only every 8 MiB or 2 s, since a write per 1 MiB chunk of a gigabyte
  would be a thousand transactions for nothing a resume needs; and everything when the hub quits,
  before its agents stop. The prefix recorded is the contiguous one the host acknowledged, never a
  temporary's size: with several SFTP writes in flight a later one can land first, and after a crash
  the temporary can be longer than the record. So a resume **cuts** each temporary back to the
  record (`setstat`, `truncate -s` else `dd`, `SetLength`) rather than trusting what is there, and
  starts again a file whose temporary is missing or shorter. Over SSH commands a chunk is answered
  once the connection took it, so the host can also hold less: that file starts again too.
- **Nothing remote resumes by itself after a restart.** Every upload that was moving comes back
  `interrupted`, and only a window takes it up, with a `TRANSFER_RESUME` or a start that joins it: the
  window holding the files (#837) is the one that can send them, and a background reconnect has only
  a cached passphrase, which a restart empties. A resume reaches its hosts **one at a time** through the
  interactive Connect, as part of the same request, so the window gets one question at a time; a question
  cancelled leaves that host's uploads resumable with a `reason`, said and recorded, and the next
  host goes on. Only the device that started an upload resumes it (`NOT_THE_SENDER`), since only it
  holds the bytes. An upload whose window is still open and whose link merely dropped resumes when
  the hub reconnects the host: nothing about it changed but the link.
- **Discard removes by recorded path; the sweep by name, age and ignorance.** Discard and the
  7-day expiry remove exactly the temporaries their record names, at once or, for a host away, at
  its next connection, the record kept as `discarded` until then. The sweep at an upload's start
  removes only what matches the hub's naming, is a file, is older than 8 days and that no record
  knows: what a hub that died before writing its record left. The 8 days are there for another hub
  uploading to the same folder, whose temporaries no record of this one knows, and which keeps those
  of an interrupted upload for 7 days; a temporary whose bytes
  are all there carries the file's own time, so a second hub's upload waiting on a conflict there
  can look old. That case was accepted: it needs two hubs uploading into one folder, one of them
  leaving a conflict unanswered.
- **Verified by size after a restart, and said so.** Over SSH commands the hub's running hash of a
  file ends with the hub; a file resumed after a restart is checked by size and reported
  `size_resumed`, rather than hashed on the host against nothing or silently reported `size`.

---

## UPLOADS — bytes over REST, placed without replacing, every outcome said (#833, 2026-11-06)

**Status:** its last point, in memory first, is replaced by UPLOAD-RESUME (#860).

- **The bytes go over REST, the rest over the WebSocket.** `TRANSFER_START`, the answers, retries
  and cancels are WebSocket messages, lock-checked as INPUT is; a file's bytes are `PUT` one chunk
  at a time (1 MiB, 4 MiB at most), each answered once the host acknowledged it. A window's socket
  carries its terminals' output, which a gigabyte of file data in the same queue would hold back;
  and answering a chunk only once it is on the host paces the client by the host, with no flow
  control of its own. The routes take `application/octet-stream` in their own scope, with their own
  body limit.
- **Never overwrite silently.** A file is written to a hidden temporary beside its target, created
  exclusively, and placed by an operation that refuses a name that exists: a hard link where there
  is one (`hardlink@openssh.com`, `ln`, `fs.link`), the plain SFTP rename, `[IO.File]::Move`. A
  check followed by a replacing rename was not taken: the target can appear in between, and then it
  is lost. Win32-OpenSSH 9.5p2 was checked by hand for each SFTP step, `posix-rename@openssh.com`
  replacing and so kept for Replace. SFTP v3 says only "failure" for a name taken, so the hub looks
  at the name after a failure. A server whose plain rename replaces, found by a probe once per
  connection, gets new files written under their own names with an exclusive open instead.
- **Conflicts are per file, answers scoped.** An existing folder is merged into, never replaced;
  each file in it that exists is its own conflict, and the start counts them per folder for a
  summary. An answer applies to a file, a folder's subtree or the whole upload; a type clash takes
  only Keep both or Skip. Every outcome (`replaced`, `kept_both` with its name, `skipped`, `merged`)
  is said per item, so a saved policy never acts unseen. "Always do this" stays the client's write
  through `planProfileWrite`, as for `when_ended`: the hub's answer is about this upload only.
- **Placed is final.** Retry re-queues failed and interrupted files only, and a cancelled one when it
  is the file named: "Retry N failed" never sends what a person stopped (#1447). A file whose
  window left keeps its temporary and resumes from the contiguous prefix the host acknowledged; the
  same drop again joins the upload rather than starting a second one beside it, and sends the
  cancelled files too. The start a window sends by itself after a reconnection names its upload
  (`rejoin`) and leaves them alone (#1462): the message is otherwise the same as a drop's, and the
  window's id survives a reload, so the hub cannot tell the two apart. It is the id rather than a
  yes or no, since two uploads of the same tree can be left at once.
- **Verified where the bytes go through a shell.** Over SSH commands the hub hashes what it sends and
  the host hashes the temporary before it is placed; a mismatch never lands under the name. Over SFTP
  and locally the protocol and the file system are trusted, and the size checked.
- **Uploads hold the connection.** The acquisition's "has channels" counts running uploads, the
  retirement of an outdated daemon waits for them, and every gesture that closes a connection asks
  first, with a count, as for terminals. Disconnect, Reconnect and `DELETE /api/sessions/:id` take
  `force`, which already means "I was told what this ends", and TERMINALS_WOULD_END carries the
  uploads' count too so one question covers both. Stop keeping and Replace take `stop_transfers`
  instead: their `force` is about other hubs' terminals, which a person answering about uploads was
  not told of.
- **In memory first.** This part keeps uploads in memory; the second part (its own issue) records
  them in `meta.db` and resumes them after a restart, with Discard, expiry and a sweep of unknown
  temporaries.

---

## FILE-TRANSFER-SETTINGS — upload keys cascade to the terminal (#835, 2026-11-06)

- What differs by host goes in the terminal profile, the only cascade with host and terminal layers, as `when_ended` did: `transfer_drop`, `transfer_confirm_drop`, `transfer_on_conflict` and `transfer_follow_cwd` at every scope; `transfer_fallback_dir` and `transfer_verify` globally or per host only, since they are about the host's file system and its SSH server, not a shell on it. A terminal's profile refuses those two.
- What is about the window goes in a global `[transfer]` section (the files panel's side, opening on a drag, transfers at once, hidden files), and its width in `[layout] transfer_panel_width`, as the sidebar's.
- Every value is checked where it is written, by tables in `@lasterm/shared` (`file-transfer.ts`) that the routes and `config.toml`'s reader share: a value a route refuses is not read from the file either, and the default holds.
- One scoped write, `planProfileWrite`: a key set for a host or globally, then the overrides nearer to one terminal dropped so that it holds there. "Always do this" (#574) moved onto it; the files panel's options (#836) and an upload's conflict step (#837) use it. It returns what it would drop, from the layers given, so that a caller can say so before writing.
- **No switch (2026-12-23).** The feature shipped unfinished behind `[experimental] file_transfer`, off by default. Uploads (#837), their resume (#860) and the panel (#836) being done, the switch and its section are gone and file transfer is on for everyone; a key left behind in `config.toml` is not read. `transfer_drop = "off"` is what keeps a terminal from sending dropped files.
- Settings can be opened at a category, a scope, a host and a terminal of the caller's (`openAt`), which the files panel's gear needs; the sidebar's selection is left as it is, and closing forgets the place.

---

## ONE-TERMINAL-SIZE — the writer decides a terminal's size, and every other client draws at it (#831, 2026-10-31)

- A terminal has one size, its PTY's. Before this, every client sent RESIZE for its own pane and the hub applied whichever came last, telling nobody else: two windows of different sizes on one terminal fought over it, and the one that resized first drew a screen laid out for another width.
- **One client decides: the one holding the write lock.** The hub drops a RESIZE from any other client, without an error: a reader's pane resizing is normal. Taking the lock makes a client's fit the terminal's size; its pane sends it at once when it differs from the PTY's.
- **With nobody holding the lock, nobody decides, and the size stays put** until a client takes the lock. Rejected: the last client to resize while the lock is free, which is the fight this ends, between any two clients that resize while nobody writes. The lock is free with clients attached only after its holder released it or left with several others attached (the hub grants it to a sole client left, and to the first client attaching to a terminal with no holder), and the web types nothing into a terminal whose lock is free anyway.
- **A writer that leaves is waited for, 10 s** (#846, 2026-11-06). The size following the lock made a reload costly: the writer's socket closed, the hub handed the lock to the sole client left, that client's fit became the terminal's size, and the writer came back a reader of a small terminal. Now the hub keeps a departed holder's lock for its window: nobody holds it, nobody types, nobody resizes, and the other clients see `WRITE_LOCK { holder: null, reserved: true }` ("Writer reconnecting" in the web). The window attaching again gets the lock back, and with it the size it left; a WRITE_CLAIM or WRITE_FORCE meanwhile is granted at once and ends the wait; after 10 s the lock is handed on as before.
  - **"The same client" is the window, under its token.** The client id is the socket's, new on every connection. The token is the device's, shared by its windows. So the web names its window in AUTH (`window_id`, a ULID in sessionStorage, which survives a reload and not a new window), and the hub pairs it with the token's id: two windows of one token stay two, and a client naming another token's window is not it. A duplicated tab copies sessionStorage, so the page holds the id out of storage while it lives and writes it back on `pagehide`. A page that crashes loses it, and its lock is handed on after the grace, as without one.
  - **Rejected: giving the lock back to the last holder only if nobody typed meanwhile**, the issue's other option: it hands the lock, and the size, to the client left first, and the PTY is resized twice, its program redrawing for a size it keeps for a second. Rejected too, a plain "free" state during the wait: it would not say why the lock is not handed on, and the hub takes anyone's input while the lock is free.
  - **10 s** covers a reload, the desktop's own after Tauri's IPC fallback (#823) included, and the web's first three reconnect attempts (1, 3 and 7 s after a drop), with room to attach again. It is also how long a client left alone waits for a lock nobody comes back for, which is why it is not longer; that client can take the lock at once.
  - Not waited for: a DETACH or WRITE_RELEASE, which say the holder is done; a client whose AUTH named no window, older than this. A hub restarted knows no holder (the lock is in memory, never persisted): its first client attaching takes each lock, as before. Surviving a restart would mean persisting the holder's window, left out: a restart is rare beside a reload, and the desktop's own hub restarts only along with the desktop's window.
- **The hub tells every client attached the size whenever it changes** (`CHANNEL_SIZE`, the one that asked included, so that it knows the PTY's real size once it stops deciding), and a client attaching in `ATTACH_OK`. A hub restarted reads it from meta.db, where every applied RESIZE is stored.
- **A pane that does not decide draws the terminal at the PTY's size**, top-left, on a neutral ground; a pane smaller than that scrolls. Not scaled with a CSS transform: xterm maps a click to a cell with the cell size it measured against the rectangle the browser reports after the transform, so selection and links land on the wrong cells. Not scaled by a smaller font either: more code, and unreadable once the gap is large; tmux, the prior art, also shows a smaller client part of the window rather than shrinking it.
- A pane out of sight (a tab in the background, a zone folded away) measures 0×0 and sends no size.
- Other window-level changes to a terminal's size, such as a side panel opening beside it (#721), follow the same rule: they change the writer's pane, whose fit is the terminal's size.

---

## ONE-STOP-PER-HOST — a stop has the host to itself, and a close the hub caused is not a stop (#674, 2026-10-25)

- Within one hub, one Replace runs per host at a time: it marks the host in `stoppingAgents` before anything else and answers `HOST_BUSY` when the host is already marked. The stop-keeping operation (`POST /api/hosts/:id/agent/stop-keeping`, docs/PROTOCOL.md § 6) takes the same marker. After refusing a quitting hub, it answers `HOST_BUSY` when the host is marked or an acquisition for it is running. The operations below only read it.
- While a host is marked, no reconnect timer or attach-triggered reconnect starts, and no agent is adopted for it. An SSH start already under way may complete; its agent is then closed. An ATTACH is still served by the live connection or from what the hub remembers.
- Requests that start while the host is marked are refused with `HOST_BUSY`: terminal opens, Restart, Connect, Reconnect, Disconnect, session and host deletion, and a host edit carrying `ssh_remote_daemon` or `os`.
- A terminal open or Restart already under way checks the marker again just before it writes its SPAWN, and writes none if the host is marked at that moment: the terminal open is told `HOST_BUSY`, the Restart answers 503, as any Restart that did not start does. The check reads the marker as it is then: an operation that resumes after a Replace has released the host goes on as if no Replace had run. A SPAWN already written is not recalled.
- Terminal opens are refused rather than queued, since a terminal opened on an agent being stopped would end with it. The STOP wait is capped at 15 seconds; an agent the STOP cannot reach is stopped with `--stop`, which takes two SSH commands of at most 10 seconds each.
- For an agent stopped with STOP, the stop reads as done only when the daemon closes its connection by itself afterwards, and, for a daemon that says `stop-accepted`, only after its STOP_ACCEPTED (REMOTE-STOP-LEFT). A DISPLACED answer, a close the hub issued (`SshAgent.close()`), or a close while the hub quits does not count, and Replace answers that the agent was not replaced. With `--stop`, a zero exit status counts as done.
- A Replace that held the host's agent calls `scheduleReconnect` once when it releases the host, if the host is then disconnected with no agent, no pending timer, no reconnect attempt or acquisition running, and no user disconnect. This recovers a reconnect the marker held back. `scheduleReconnect` ignores the call while the hub quits.
- A reconnect timer that fires while a connected agent serves its host builds no second one. Before this decision, an ATTACH that reconnected a host left the earlier timer armed, and that timer then replaced the adopted agent.

## ROUTE-BOUND-HOST-TRUST — a host key is trusted for the route it was seen on, and a revocation always wins (2026-10-02)

- A target's key is trusted for its address and the host's declared jump together: direct, a saved jump host (by its id and its current address), or a jump spec (by the bastion address `planJump` reads from it). Through a bastion the target's name is resolved on the bastion's side, so one address on two routes can be two machines (#685). A host with no SSH address has no route.
- The hub's run-long "trust once" cache is keyed by saved host and that route, for sessions, reconnects and the connection test alike: a key accepted on one route is asked about again on another. A changed route needs no cache invalidation, since it has another key.
  - **Kept per saved host as well** (#1228, 2026-11-27): an answer about one saved host is never trust for another saved host on the same route, which decides its key from its own pin. The host the answer was given for keeps it for the run, accepted before its own pin as before, until a later answer for that host and route replaces it or the host is deleted. Rejected: comparing every host's pin before the run-long acceptance, its own included. That made the answering host's own reconnects fail after a "Trust once" on a changed key, and needed new mechanisms for them; the defect was the crossing between hosts.
- A host's stored pins belong to its current route. An update that changes the target's address (hostname or port) or its jump declaration clears the target pin (`ssh_fingerprint`), and one that changes the jump declaration also clears the spec jump pin (`ssh_proxy_fingerprint`), in the same update. Changing a saved jump host's own address clears its pin and the target pins of the hosts that go through it. Deleting a jump host changes the route of the hosts that went through it (`ON DELETE SET NULL`: direct, or a spec left beside the id), and their pins are cleared with it. A pin is read and written only for the route it belongs to: a connection prepared before an edit neither uses the new route's pin nor records one for a route the row no longer declares; an attempt whose target pin write is refused for that reason ends with a message to connect again, and one that needs no write completes on the route it was prepared for, as a connection already open before an edit keeps running; a jump pin that can no longer be recorded leaves that jump unpinned. A saved jump host is reached as a bastion directly at its address, so its pin serves that use only when the host is itself declared direct. A changed user name is not a route change (#684). Pins recorded before this decision carry no route; they are taken as belonging to the host's route at upgrade, so a pin left stale by an earlier version (a route edited while #684 was open) is offered only to a route that presents that exact key; any other target key is handled as on any pinned host: refused when `known_hosts` marks it `@revoked`, accepted when it is the key that host last accepted for this run on that route, otherwise a mismatch question in a Connect or a connection test and a refusal in a reconnect, which asks no host-key question.
- A key a readable `known_hosts` file marks `@revoked`, under the host's address or its `~/.ssh/config` alias, is refused on every connection — session, reconnect, connection test, bastion — even when it is pinned or was accepted earlier in the run; an unreadable file is skipped as a missing one is. A revocation is the user's own SSH saying a key must no longer be trusted, and a pin recorded before it does not outrank it.
- **The connection test reads `known_hosts` as a session does** (#1217, 2026-11-26). Its key question carries the same `known_hosts` verdict (`trusted` or `other-key`, with file and line), under the address and the `~/.ssh/config` alias it looks keys up by. Under `trust_known_hosts`, a first target key `known_hosts` trusts is accepted without asking, as a session accepts it.
  - **Pinned on the saved host's saved route only.** A key accepted that way on a new host or an edited route is recorded nowhere: it lets that test through. Rejected: caching it for the run, as a "Trust once" answer is: a key nobody was asked about is never cached.
  - The silent pin re-reads the pin just before writing. A pin found absent or already equal to the key is written or kept, and the test goes on; one that differs, or a write refused because the route changed, ends the test with a message to connect again: a pin written meanwhile is never replaced.
  - A revocation found only when the key is decided on (a file that changed, or became readable, after the attempt) refuses, as it does at the attempt.
  - **The dialog states what the hub found and offers the setting only where it applies.** The evidence reads "This exact key is already in `<file>:<line>`" and the warning "A different key is listed for this host in …": the hub reads two fixed files, cannot tell whether OpenSSH uses them, and may have matched the alias rather than the address shown. The "reason enough from now on" checkbox shows on a first-connection question only, since the setting never skips a changed key's question (2026-11-27).

---

## STORE-ONLY-DESKTOP — the desktop app ships through the Microsoft Store only (2026-10-02)

**Status:** the Windows hub is published as a zip of the executable and its native addons since
HUB-ADDONS-BESIDE (#889); the rest holds.

- The only desktop package distributed is the one the Microsoft Store signs. The Store signs it at no cost; the GitHub installers were unsigned, so Windows warned about an unknown publisher, and Authenticode signing is a recurring cost not taken.
- The release workflow publishes the agents, the Windows hub executable and `SHA256SUMS-<version>.txt`, and no desktop package: no NSIS `setup.exe`, no MSI, no unsigned MSIX. It still packages the unsigned MSIX when the three `MSIX_*` variables are set, as the workflow-run artifact `msix-x86_64-pc-windows-msvc` (kept 30 days), for the Store submission (#619); that package is never uploaded to the release.
- The package the Store signs is not attached to the GitHub release: releases are immutable once published (repository setting, 2026-12-30), so nothing can be added after the Store has certified a version. `winget install 9P82QRJ6VDWL --source msstore` installs it. `SHA256SUMS-<version>.txt` lists the agents only: the hub's agent fetch reads it.
- File-system virtualization stays on: the package does not declare `unvirtualizedResources`, which Microsoft reserves for some games and for apps packaged with an external location because it defeats a clean uninstall. A Store install therefore keeps the files it creates under `AppData` in the package's private folder, removed at uninstall; the paths this repository documents describe an unpackaged build, and the Store paths are documented once observed on Windows.
- Supersedes the second bullet of DESKTOP-UPDATES: the Store updates the desktop app, winget installs the package the Store signed, and there is no release-asset install to update by hand.

---

## REMOTE-DAEMON-PRESELECT — ask at host creation, with Yes preselected (2026-10-01)

- Refines REMOTE-DAEMON: the Add Host dialog asks, for a Unix SSH host, whether it may keep a small agent running, with Yes preselected and a disclosure of its 30-minute idle stop, systemd-without-lingering logout risk, and No behaviour. The batch import and Duplicate do not ask (below).
- The global `[ssh] remote_daemon` default remains false, and existing hosts and API-created hosts without the field retain their current inherited behaviour.
- The Add Host dialog offers Yes (preselected), No and "Follow the global setting"; the batch import offers one Yes/No checkbox for the whole batch, ticked by default; Duplicate copies the source host's answer.
- Windows hosts keep a daemon as others do, reached through the relay (REMOTE-DAEMON-RELAY, #755); the dialog stores their answer like any other.
- The hub-side operation to disable and stop an already-running agent is a separate change.

---

## AGENT-DAEMON-LOG — one file per day, and a number of them kept (#646, 2026-09-29)

- An agent daemon appended to `logs/agent-daemon.jsonl` for as long as it ran, never rotated: a remote daemon left for months, as on the Raspberry Pi, grew it without bound. It now writes one file per UTC day it logs something, `logs/agent-daemon.YYYY-MM-DD.jsonl`, through `tracing-appender`'s daily rotation, as Candeo's log does.
- **Days, not a size.** The hub's logs move aside at 10 MB (`hub.jsonl.old`), and doing the same here was the first design. It was dropped: a rename can be refused (on Windows, by anything holding the file without sharing deletion), and a daemon that keeps appending meanwhile grows the full file again, the very failure being fixed. A new day's file is a new name, which nothing holds; no file is ever renamed.
- **A count, not an age.** The `[logging] agent_files_kept` most recent files are kept, 7 by default (a week of activity covers "it started on Monday"), `0` keeping all, as OpenRGB's `file_count_limit`. Days without activity have no file, so a quiet daemon keeps a longer history in as many files. The cap counts files, not bytes: at INFO the daemon logs its lifecycle and little else, and it is the level that bounds a day.
- **Pruned by the daemon**, when it starts and when a new day's file starts, by the date in the names: only `agent-daemon.YYYY-MM-DD.jsonl` regular files. `tracing-appender`'s own `max_log_files` is not used: it goes by creation time, counts any file with the prefix and the suffix, and reports on stderr. A file that cannot be deleted is a warning in the log, tried again at the next occasion; the warning written from inside a write goes through a short-lived thread, so the log never re-enters itself.
- **The old file** `agent-daemon.jsonl` is left alone, as anything in `logs/` that is not a daily file. Only daemons that were never released wrote it, so the pruning that once dated it by its last write went before the first release.
- **A setting, passed at launch.** Settings › Logs writes it (`PUT /api/config/logging`). The hub reads it when it starts a daemon, local or remote, and passes `--log-files-kept`; one already running keeps its count. A remote binary gets it unasked, as the local one does: before the first release, a remote binary was asked first (`--help`), as for `--idle-timeout`, because a build of main could deploy a release older than the option; every agent a hub can now deploy knows both.

---

## DESKTOP-UPDATES — the desktop app does not update itself (#645, 2026-09-29)

**Status:** the second bullet is superseded by STORE-ONLY-DESKTOP (2026-10-02); the fourth by STORE-UPDATE-NOTICE (#1214); the rest holds.

- The desktop ships no updater. `tauri-plugin-updater` was registered in builds without an MSIX identity, with an endpoint and a public key, but nothing ever called it, and no release published the `latest.json` and signature it would have read: a GitHub-release install never updated. It is removed with everything that served only it: its configuration and capability, the `@tauri-apps/plugin-updater` package, the MSIX-identity probe that kept it out of Store builds (#112), and `scripts/generate-updater-key.sh`.
- Each channel updates its own installs. The Microsoft Store updates the MSIX build, and winget the MSI and NSIS installs it makes once it lists Lasterm (#620). An install from a GitHub release asset is updated by hand, by installing the newer release.
- Wiring the updater instead would have taken a signing key kept as a CI secret and in step with the key in the app, a `latest.json` and a signature on every release, a request to GitHub at start-up to declare in the privacy policy, and a consent prompt, for the one channel no package manager covers.
- A notice that a newer version exists may come later. It would only say so; it would download and install nothing. Not now.

---

## KEYBOARD-NAV — tabs, panes and the window's zones from the keyboard alone (#637, 2026-09-28)

- Windows Terminal's default keys, added to the table of APP-SHORTCUTS: Ctrl+Tab and Ctrl+Shift+Tab go to the next and previous tab, wrapping; Ctrl+Alt+1..8 to tab N, and Ctrl+Alt+9, or a number past the count, to the last. Only the tabs the bar shows count: with `[tabs] scope = "perHost"`, those of the host in view. Alt+arrows move the focus to the pane on that side; Alt+Shift+arrows move a divider. Ctrl+Shift+W closes the focused pane (`pane.close`), no longer the whole tab.
- **Alt+arrows leave the shell.** `terminal-keys.ts` turned them into a word motion, as xterm 5 did (`altArrowSequence`); that mapping is gone, and the shell moves by word on Ctrl+←/→, which xterm sends untouched, as in Windows Terminal.
- **AltGr is not Ctrl+Alt.** A browser on Windows reports AltGr with `ctrlKey` and `altKey` both set, so AltGr+3 (# on AZERTY) would have been Ctrl+Alt+3. No chord matches while `getModifierState("AltGraph")` holds; the key reaches xterm, which types its character. A Ctrl+Alt+digit the browser does not report as AltGr goes to its tab. The tab numbers are matched on `ev.code` (`Digit1`..`Digit9`), so they are the digit row on every layout; the arrows on `ArrowLeft`.., which leaves the numeric keypad's to Windows' Alt codes.
- **Which pane.** The panes' rectangles come from the split tree (each split's ratio; the dividers are the same few pixels everywhere): Alt+arrow goes to the nearest pane on that side that overlaps the focused one along the other axis, the one it shares more of its side with between two as near, and nowhere at the tab's edge. Empty panes are panes like any other, so an empty pane's picker can be reached. The focused pane is the one holding the keyboard, else the tab's active pane.
- **Which divider.** Alt+Shift+arrow moves the nearest divider on that side of the pane towards the arrow, by 5% of its split, within the 10–90% the mouse drag enforces (`clampSplitRatio`, which `updateRatio` uses too). At the tab's edge, where there is none on that side, the divider on the other side moves the same way, as in Windows Terminal: the pane shrinks.
- **Closing a pane** runs the pane's own "Close Pane": a live terminal keeps running, an ended one is deleted unless "Keep ended terminals" says otherwise (`onClosePane`), and an empty pane gives its room to its neighbour. A tab's last pane closes the tab, as its × does (`onCloseTab`). The palette keeps a Close Tab row, now without a chord, and gains Close Pane with Ctrl+Shift+W.
- **Focus zones.** Ctrl+F6 and Ctrl+Shift+F6 go round the host rail, the terminal list, the tab bar and the focused pane from anywhere, a terminal included; a zone that is hidden or has nothing to focus is passed over. F6 and Shift+F6 do the same outside a terminal, as Windows' own F6 does in Explorer and Edge, but in a terminal they are its program's: htop sorts with F6 and Midnight Commander moves files with it. So the table gives each action one chord of its own, which holds everywhere and is kept from the PTY, and may give it another for outside a terminal (`OUTSIDE_TERMINAL_SHORTCUTS`), which the window's listener honours only when the key is not typed in xterm's input (`windowShortcutOf`, from the event's target) and a terminal's key handler never takes. Settings › Keybindings shows both: "Ctrl+F6 (F6 outside a terminal)". Each zone has one element that takes Tab (a roving `tabindex`: the selected host, the selected terminal, the active tab), and its arrows move between its items: the rail follows its grid (← and → within a row, ↑ and ↓ between rows, over the group headers; Home, End; Enter or Space selects the host), the tab bar goes ← and → (Enter or Space activates, Delete closes as the × does), the list ↑ and ↓ (Enter opens the terminal and takes the keyboard into its pane). Esc there goes back to the pane. The focus ring is the theme's accent.
- While a modal dialog marked with `aria-modal` is visible, the table's chords wait even if focus is on the body or a lower dialog. Ctrl+Shift+1..9 also waits. The visible dialog's own chord can close it (`data-own-shortcut`), and Ctrl+/ toggles Shortcut Help (`runsInModalDialog`). While SSH Ports is in front, all window chords wait. Opening the help gives it focus above the current dialog. Closing help while it is covered leaves focus in the upper dialog. When closing the top dialog leaves focus outside the revealed dialog, the shared focus handler tries the opener, the revealed dialog's last focused control, and then its initial control. When the last dialog closes and focus is lost, it tries the opener and then the closing dialog's fallback. Enter and Escape require a fresh press after a dialog closes.
- The empty pane's host picker leaves the keys held with Alt, Ctrl or Meta to the window: Alt+↑/↓ moves the focus to another pane without moving the picker's highlight on the way.
- **Settings from the keyboard** (added 2026-09-29). Ctrl+, opens and closes it, as in Windows Terminal and VS Code: `settings.open` in the table, kept from the PTY, matched on the comma character (unshifted on US, AZERTY and QWERTZ), and named on the palette's Settings row and the rail's gear tooltip. The panel is a modal dialog:
  - On open the keyboard lands on the current category of the menu; on close it goes back where it was, or to the pane when that was nowhere any more (opened from the palette).
  - The menu has a roving `tabindex`: ↑ and ↓ move, across its groups' headings, and show each category as they go, Home and End go to the ends, → or Enter go into the detail's first control (the detail itself when it has none, as while the settings load; Keybindings' first is its link to the shortcuts overlay since #639).
  - Esc in the detail comes back to the category's item unless the control used the key (`defaultPrevented`); Tab goes from the menu to "About Lasterm" at its foot, then to the detail's first control, or round to the panel's first when the detail has none, and Shift+Tab comes back the same way (#1378). Esc anywhere else in the panel closes it. The window's own Esc closes Settings only from outside a dialog, so the panel's rule holds.
  - The scope tabs (Global, Host, Channel) are an ARIA tablist: ← and → move and select, Home and End go to the ends.
  - F6 (outside a terminal) and Ctrl+F6 move between the menu (with "About Lasterm"), the detail and the close button: the window takes the zone keys behind a modal and runs none of its own, and the panel runs its own on them. Tab goes round inside the panel.
  - Every control of the panel and of its categories shows the theme's accent ring on `:focus-visible`.
  - What takes the keyboard is decided in one place (`utils/focusable.ts`): a control counts whatever its size or opacity, and only what the browser skips is left out (`display: none`, `visibility: hidden`, disabled, inert, `tabindex="-1"`). The switches (`SettingControl`'s toggle) were checkboxes of size 0 whose focus nobody could see: the checkbox now covers its track (`role="switch"`, Space turns it, as a checkbox; not Enter, which a checkbox does not take), and the ring is drawn on the track. Each control is named by its row's label.
  - Nothing in Settings is left to the mouse alone: a theme card's edit button, which sat inside the card's own button and showed only on hover, is beside it and shows on focus; an imported font's card and the agent import's drop zones were clickable divs and are buttons now; the font picker and the agent import are modal dialogs (the keyboard goes in and comes back, Esc closes, Tab stays inside), the font picker's tabs a tablist and its installed fonts a listbox walked with ↑ and ↓; the profile delete confirmation keeps its own keys and starts on Cancel. A spec reads every Settings component for a click handler on an element the keyboard cannot reach.
- **Key hints and the shortcuts overlay** (#639, added 2026-09-29). Nothing said which keys work where; no tooltip per control (it hides its neighbours, pops up on every move and turns into noise), and nothing extra for screen readers, which already announce each control's role and state. Instead:
  - **One source.** `utils/key-hints.ts` holds the keys that work in each place: Settings' menu, its scope tabs, and in a category's detail the focused control's own keys by its kind — read from its ARIA role, else its element: switch or checkbox (Space toggle), select (↑↓ choose), range or slider (←→ adjust, Home End ends), text or number field (none), radio or option (←→ choose) — then Esc back to the menu; the rail (←→↑↓ hosts, Enter select), the terminal list (↑↓ terminals, Enter open) and the tab bar (←→ tabs, Enter open, Delete close) on their items, each followed by F6 next area. The app's own keys come from the table, never written there: the zones' F6 is `outsideTerminalKeys("zone.next")`. Both strips and the overlay read this module.
  - **A select's hint says ↑↓, not Alt+↓.** Alt+↓ is the table's `pane.focusDown`, which the window takes from the page even behind a modal dialog (above), so a select in Settings never gets it.
  - **The strip.** A quiet line like the host picker's footer: at the bottom of Settings while it is open, and, for the rail, the list and the tab bar, in one place under the rail and the list, only while the keyboard is in one of them. It is a second row of the window's grid spanning the rail's and the list's columns; the terminals span both rows, so the strip coming and going never resizes a terminal and is never drawn over one. Too narrow for its keys (the rail alone, with the list folded away) it shows none. On a zone's other controls (a footer button) it names F6 alone; in a text field (a rename) and in the panes, nothing. The grid now places each column's element explicitly: by auto-placement, the terminals took the list's column, of width 0, when the list was folded away (`v-show`).
  - **For the keyboard only.** It shows while the last thing the user did was press a key other than a lone modifier, and goes on a click or a touch (`useKeyboardFocus`): the rule `:focus-visible` follows for the ring, kept in one tracker so that the strip can follow it and a spec can drive it (happy-dom matches `:focus-visible` on any focus). It is `aria-hidden`, and uses theme tokens only.
  - **The setting.** Settings › Appearance › Keyboard › Show key hints, global, on by default: `[keyboard] key_hints`, a UI section of its own, where the chords' overrides would go once they are configurable (#632); `PUT /api/config/ui` validates it as the other UI booleans.
  - **Ctrl+/** (`help.shortcuts`) opens and closes the overlay, kept from the PTY (readline's undo, which Ctrl+- still is). It is matched on the `/` character, as Ctrl+, is on the comma, but with whatever Shift typing it takes (`shiftAsTyped` in the chord): `/` is Shift+: on AZERTY and Shift+7 on QWERTZ, so Ctrl+Shift+: and Ctrl+Shift+7 there, and the numeric keypad's `/` everywhere. On US, Shift makes it `?`, so Ctrl+Shift+/ is no chord. It is shown as Ctrl+/.
  - **The overlay** is a modal dialog (`useModalFocus`: the keyboard goes onto its search field, Esc closes, Tab stays inside, the keyboard goes back where it was, or to the pane when that is gone, as when opened from the palette). It lists every action of the table in its order, grouped by its id — General (`palette.*`, `help.*`), Tabs, Panes, Areas (`zone.*`), Settings (`settings.*`) — under the names the table gives them (`APP_SHORTCUT_NAMES`, which Settings › Keybindings reads too), then the keys inside the rail, the list, the tab bar and Settings, from the hints' module. The search keeps the rows holding every word typed, in their name, their group or their keys. The palette's "Keyboard Shortcuts" row (Ctrl+/) opens it, and Settings › Keybindings links to it; it could become that page once #632 makes keys configurable. The terminal search's keys (Ctrl+Shift+F, Alt+C/R/W) are not in the table, so the overlay does not list them; Keybindings still does.
- The tab bar's tooltips name the chords, read from the table: each tab its Ctrl+Alt+N, the lowest that truly reaches it (tabs 1 to 8 of the bar, and the last one Ctrl+Alt+9 when it is further along), and a line for Ctrl+Tab / Ctrl+Shift+Tab; the "+" its Ctrl+Shift+T. The tab's × names none: Ctrl+Shift+W closes the focused pane, not the tab.
- A browser tab keeps Ctrl+Tab and Ctrl+Shift+Tab for itself, as it does Ctrl+Shift+T and Ctrl+Shift+W; the desktop app gets them.

---

## APP-SHORTCUTS — tabs and panes take Windows Terminal's chords, from one table (#631, 2026-09-28)

**Status:** one point superseded by KEYBOARD-NAV — Ctrl+Shift+W closes the focused pane
(`pane.close`), the tab only with its last pane; `tab.close` left the table. The rest holds.

- Ctrl+Shift+T opens a new tab, Ctrl+Shift+W closes the tab, Alt+Shift+= splits the focused pane right and Alt+Shift+- splits it down. The palette and Settings › Keybindings listed Ctrl+T, Ctrl+W, Ctrl+\ and Ctrl+-, which nothing handled; those stay the shell's: transpose, delete a word, SIGQUIT and readline's undo.
- One table, `APP_SHORTCUTS` (`utils/app-shortcuts.ts`), holds every app shortcut, the palette's included, keyed by a stable action id (`palette.open`, `tab.new`, `tab.close`, `pane.splitRight`, `pane.splitDown`), each chord as data: modifiers, and a key or a physical key. One matcher tests an event against a chord. The window's capture-phase listener runs the matching action, a terminal's key handler returns `false` for every chord of the table so none reaches a PTY, and the palette and Settings › Keybindings read their labels from the table. The table is the basis for configurable keybindings: a chord would be overridden by its id.
- An action runs as the tab bar and the panes run it, and the palette's rows for these actions run the same code as their chords: a new tab is the "+" button's (`onAddTab`), the tab closes as its × closes it (`onCloseTab`, which deletes the ended terminals the setting says to delete), and a split is the focused pane's, under Settings' pane limit (`onSplit`). The palette's rows had their own copies, which skipped the ended terminals and the limit.
- The split chords are matched on `ev.code`, `Equal` and `Minus`: with Shift held, `ev.key` is "+" and "_" on a US layout, and AZERTY and QWERTZ put = and - elsewhere or behind Shift. They are the two keys right of 0 on every layout, whatever it prints on them (on AZERTY, split down is Alt+Shift+)). Letters are matched on `ev.key`, so Ctrl+Shift+W is the key marked W. AltGr, reported as Ctrl+Alt, is none of the chords.
- No other binding of the app uses these chords: search is Ctrl+Shift+F, with Alt+C, Alt+R and Alt+W while it is open, and the profile shortcuts are Ctrl+Shift+1..9. The desktop app declares no native accelerator.
- A browser tab keeps Ctrl+Shift+T and Ctrl+Shift+W for itself (reopen a closed tab, close the window): Chrome never hands them to the page. The desktop app gets them; in a browser tab, the palette runs the same actions.

---

## PALETTE-SHORTCUT — the command palette opens with Ctrl+Shift+P (#624, 2026-09-28)

**Status:** the predicate `isPaletteShortcut` became the `palette.open` entry of the app's shortcut
table (APP-SHORTCUTS), which the window and the terminals still both read. The rest holds.

- Ctrl+Shift+P opens and closes the palette, as in Windows Terminal and VS Code; Cmd+Shift+P too, since the palette has always taken Cmd for Ctrl. It replaces Ctrl+K (UX-11), which the app no longer takes at all: readline's `kill-line`, nano's cut and emacs rely on it.
- The chord never reaches a PTY. The window's capture-phase listener opens the palette and calls `preventDefault()`, but xterm does not look at `defaultPrevented`: with Ctrl+K, the terminal still sent `^K` to the shell, and in bash or nano that erased what the user was typing. So the key handler a terminal gives xterm returns `false` for the chord, on keydown, keypress and keyup alike.
- One predicate, `isPaletteShortcut` (`utils/palette-shortcut.ts`), is read by both, so the window and the terminals cannot disagree on the chord. Settings › Keybindings shows it from the same module; it named Ctrl+P while Ctrl+K was the key that worked.
- No other binding of the app uses Ctrl+Shift+P. The profile shortcuts are Ctrl+Shift+1..9, and search is Ctrl+Shift+F.

---

## SSH-KEEPALIVE — one fixed keepalive, and no host setting for it (#607, #611, #612, 2026-09-28)

- Every SSH connection the hub opens carries ssh2's keepalive: a host's own, which a remote daemon is reached over too, a jump host's, and a Test connection's. A request goes out every 15 s, and the connection ends once 3 in a row go unanswered, so a host that went silent without closing TCP is lost 60 s after its last answer (`ssh-keepalive.ts`). That loss takes the path of any other: the session is disconnected, a reconnect is scheduled, and a restart waits for the host (#605).
- The values lean towards tolerance. A live server answers each request as it reads it, and at most a channel window (about 2 MB) is queued ahead of it, so only a saturated link slower than about 50 KB/s could lose a connection that was alive. On stdio that would end its terminals.
- A constant, not a setting. No other SSH timing is one, and a per-host value could only weaken this: "0 = off" brings back a host that shows connected while gone, and anything longer delays a restart that is waiting for it.
- The hosts' "Keep Alive (s)", which nothing ever read, is removed rather than wired (#611). Read as the interval, every stored 60 would have meant three to four minutes before a vanished host is noticed; read as a silence window, it would mean what no other SSH client means by it. "History (days)" went the same way (#612): spool GC's bounds are global and delete every chunk older than seven days, so its 30 days never applied, and a per-host bound would add a lookup across the two databases to GC for a privacy case nobody has asked for.
- The host routes ignore both fields, as any field they do not know. The columns stayed while a downgraded hub could still name them in its `INSERT` (STORAGE.md § 9.1), and went with the `meta.db` baseline before the first public release (STORAGE.md § 9.3).

---

## ENDED-TERMINALS — what a pane does over a terminal that has ended (#574, #580, #592, #605, 2026-09-28)

- "When a terminal ends" (Ask, Restart, Close) is a terminal profile key, `when_ended`, cascaded like the font: global, per host, per terminal. "Always do this" on the overlay writes it for the host or everywhere, and drops the overrides closer to that terminal so that the choice holds where it was made. Close asks no second question; `[panes] keep_ended` decides whether it deletes the terminal (#574).
- An end the hub caused is never acted on as it happens: a kill, a session closed, an agent replaced, a quit. The pane keeps the overlay and says the terminal was stopped from elsewhere, since restarting would undo a kill or race the replacement or the quit (#580).
- An end found later, at launch, on a reload or an attach, shows the overlay first, then follows the setting once, when its pane is on screen in the window that has the focus (#592). Never in the background, where nobody sees what restarts, and never in two windows at once. The hub also claims a terminal being brought back, so a second SPAWN naming it is refused while the first runs.
- The hub records why it ended a terminal, in `channels.end_reason`. Found later, `killed` keeps asking, because a deliberate stop is never undone by a setting; `stopped`, an agent replaced or a quit, follows the setting, which is the case that asked for this. STATE_SYNC names the killed ones, so a window that was away learns it before it could bring one back.
- The card shows only when the pane asks something; otherwise a quiet status line says what is happening (#595). A restart whose host is away waits for it instead of failing (#605).
- A pane over an ended terminal shows what it last printed, from the spool, under the card, always: whether that output is kept at all is `[gc] dead_retention_hours`, and whether the pane stays is "When a terminal ends" (#927, the user's choice). The card draws no scrim and no blur, and lets the wheel and selection through to the terminal everywhere but on itself, so that output can be read, scrolled and copied; a pane that watched its terminal end keeps that whole ending when its socket comes back, if the hub still says it ended. The card over a terminal the hub has no record of keeps its scrim: that screen is not that terminal's. Output replayed from what the hub kept rings no bell.

---

## REMOTE-DAEMON-SCOPE — a remote daemon leaves the login session only where the host lingers (#600, 2026-09-27)

- Started by the hub's SSH `exec`, a remote daemon lives in that connection's logind session (`session-N.scope`), which `KillUserProcesses=yes` or a `loginctl terminate-session` ends, with every terminal it holds.
- The launch asks whether there is a `systemd-run`, whether lingering is on for the user, and whether the connection reaches the user's manager. When all three say yes, the daemon starts under `systemd-run --user --scope --collect` in a transient scope under `user@<uid>.service`. Otherwise, and when `systemd-run` refuses, it is detached in the session as before (`setsid`, else `nohup`). A refusal starts nothing, so the fallback never makes a second daemon.
- Only with linger: without it the user manager stops at the last logout and takes the scope with it, while the session scope survives the logout wherever `KillUserProcesses=no`, Debian's default. The scope is never worse than the session.
- A scope, not a service: it keeps the session's environment, the one the terminals inherit, where a service would get the user manager's; and it ends when its last process does, so a `nohup` job or a `tmux` server outlives the daemon as it did in the session.
- A new unit name at every launch, since `systemd-run` refuses a name still loaded. Nothing finds the daemon by its unit: the hub, `--stop` and the identity record go by the socket (SPEC.md § 3.2).

---

## TERMINAL-ENV — the agent builds each terminal's environment, and scopes store changes (#576, 2026-09-26)

- The agent spawns every PTY from a cleared environment and builds it in order: the base (`inherit`, the agent's own environment; `minimal`, a fixed list taken from it and never invented), the inherited `NO_COLOR` dropped, the terminal's identity (`TERM=xterm-256color` on Unix, `COLORTERM`, `TERM_PROGRAM`, `TERM_PROGRAM_VERSION`), `env_unset` then `env`, and elevation's variables last. It happens on the terminal's host because only the agent there knows that environment; the hub only ever knew its own.
- A scope, global, host or terminal, stores its changes, a value or a removal, never the environment they produce, so a variable that appears on the host later still reaches new terminals. The closer scope wins either way. A removal is `null` in a profile and `false` in `config.toml`, which has no null.
- Settings › Environment asks the host's agent for its variables live (`ENV_QUERY`), and neither side stores or logs them, names included. Only what a person types is stored.
- A terminal on an SSH host that runs the host's default shell with no arguments starts as a login shell, as `ssh host` gives, so `PATH` is right whatever the remote agent was started with. Local terminals are unchanged.
- SPAWN's `env_mode` is required, and the hub asks every agent for its variables: before the first release, an agent without the `env-modes` capability was asked nothing, and the hub answered `AGENT_TOO_OLD`. Every agent a hub can now meet has it.

---

## HUB-IDENTITY — a daemon serves several hubs, and a channel belongs to the hub that spawned it (#127, 2026-09-25)

- Before, the last connection won: it saw every channel, and received the output queued while nobody was connected. Channels live in a hub's `meta.db`, so the daemon now keeps them apart by who spawned them.
- The owner is the SHA-256 of a per-hub key, `hub-key` in the state directory, created once and sent in the AUTH of every daemon connection. The daemon keeps only the hash and compares it in constant time. A malformed key stops the hub rather than being replaced: a new key is a new owner, and the old one's channels would be out of reach with nothing to say why.
- Another owner's channel answers exactly as an unknown one does. Each owner has its own queue while it is away, and a new connection displaces only its own hub's previous one. A connection that does not open with an AUTH carrying a key is refused with an `ERROR` and closed: before the first release, every hub sends one, so the daemon keeps no owner for keyless hubs. Stdio mode, one connection with no AUTH, has a single owner of its own, `stdio`.
- STOP, sent over the hub's own connection, refuses while other hubs hold channels there unless it is forced; the host shows how many.
- Rejected as the identity: the TLS key, whose rotation (#193) would orphan every channel, and the primary token, which every hub reading the same `auth.json` shares and which a remote daemon is never given: its AUTH carries an empty token and the key.
- Not a boundary against the account itself (SECURITY.md § 3.6). Quit still stops a shared local agent, and with it the other hub's local terminals (#142).

---

## PWA-UPDATE — the hub decides which UI a page runs (#132, #564, 2026-09-25)

- A browser tab compares its build with the one `GET /api/health` reports on every connection, and takes a chunk that fails to load for the same news. A hidden tab reloads at once, a visible one shows a banner. The desktop does none of this: its UI is bundled with it.
- The service worker is hand-written and caches almost nothing: navigations go to the network every time and nothing caches `index.html`; only the build's hashed `/assets/*` are cached, per build. A precaching plugin such as vite-plugin-pwa would bring Workbox for the opposite default, a cached `index.html`, which is how a page gets stuck on an old version.
- It registers only in a browser, in a secure context, and a browser registers none over a certificate error, so with the hub's generated certificate the web UI stays an ordinary tab. Installing it takes an operator certificate from a CA the browser trusts, and a fixed port (SPEC.md § 3.4).

---

## REMOTE-DAEMON-RELAY — a daemon the SSH channel cannot reach goes through a relay (#755, 2026-11-22)

- Where the SSH server refuses `direct-streamlocal` (`DisableForwarding`, `AllowStreamLocalForwarding no`, a key's `restrict`), the hub runs `lasterm-agent --attach` in an exec channel. It connects to the daemon's socket as the account and copies bytes both ways, as Docker's `docker system dial-stdio` does for `ssh://` hosts.
- Chosen over loopback TCP with `direct-tcpip`, which any local account could reach and which forwarding refusals block too. Also chosen over AF_UNIX on Windows, which depends on Win32-OpenSSH serving `direct-streamlocal` and does nothing for hardened hosts.
- The channel stays first where it works: it needs no process on the host. Only a proven refusal (the channel type refused outright, or the socket seen listening and the channel still failing) is remembered, so that a first connection to a stopped daemon on a host without `/proc/net/unix` does not mark a working server as refusing.
- The ordinary relay reports its outcome through the `lasterm-attach:` lines on stderr. A PowerShell `DefaultShell` turns every non-zero status into 1. Strict Linux absence checks also require exit status 3 and the complete pair of `start` and `nothing-listens` markers.
- A relay failure fails the connection. It never falls back to stdio: on a reconnection that would start new shells under the ids of terminals the daemon still holds.
- "Keep the agent left here and connect" deploys nothing, so its relay runs only an agent it verified: the file the deploy would use, accepted with the deploy's own priority (this hub's agent when it has one, else the pin or the hash trusted this session), never the bare `lasterm-agent` of PATH (#43).
- An explicit recovery of held terminals on a recorded direct Linux SSH endpoint can use a separate temporary relay when the installed executable differs from the hub's verified Linux binary. It attaches to the recorded socket with the same SSH peer and protocol checks. The temporary file is checked against the hub's SHA-256 and is used only for attachment (#1297).
- A Windows host is reached through the relay alone: no SSH channel carries a named pipe. Its daemon is started by `--daemon --detach`, broken away from the Win32-OpenSSH session's job (`CREATE_BREAKAWAY_FROM_JOB`), which kills what it holds at the session's end. WMI's `Win32_Process.Create` and Task Scheduler, which a child also survives the session through, are not used (the maintainer's choice, 2026-11-21). Where the job forbids breaking away, the host runs on stdio and says why: no daemon listened before, so nothing it holds is lost.

## REMOTE-DAEMON — a remote agent that outlives its SSH connection, on request (#79, 2026-09-22)

- Over stdio the agent is a child of the SSH session, so a dropped transport or a hub restart ends it and every PTY it holds. A daemon is started detached, listens on a Unix socket in its state directory on the remote, and the SSH connection reaches that socket through `direct-streamlocal`. What comes back speaks what the local daemon speaks, so `LastermAgent` drives it unchanged.
- Off by default (`[ssh] remote_daemon`), and a host's own answer wins: leaving a process on someone else's machine is a thing to agree to rather than to discover. A Windows remote's daemon is reached through the relay (REMOTE-DAEMON-RELAY).
- Connect before launching, always. The agent unlinks a socket it cannot bind, so a daemon started on a live one's socket would take its place and leave its terminals unreachable.
- At hub start, such a host's terminals stay orphan and the hub does not dial out: reaching a host can need a password, and nobody is there to answer. Selecting the host reconnects and adopts them.
- The daemon exits after 30 minutes holding no terminal with no hub connected (`--idle-timeout 1800`): it lives on another machine and has to end by itself.

---

## RELEASE-PM-PIN — the release workflow rebuilds only tags that pin the package manager (#236, 2026-09-05)

- pnpm 11 reads its settings from `pnpm-workspace.yaml` and ignores the `pnpm` field of `package.json`, so a tag published before that move keeps its advisory overrides and build policy where pnpm 11 does not look. Rebuilding such a tag resolves dependencies differently from the artefacts that shipped under it, which is not a rebuild.
- Every `pnpm/action-setup` step therefore takes its version from `package.json`'s `packageManager` and passes no `version` input. The action compares the two literally and throws `Multiple versions of pnpm specified` when both are present and differ, and the comparison is string equality, so a matching input would be the same pin written eleven times.
- This narrows RELEASE-AUTO-CHAIN: `workflow_dispatch` remains a recovery path for a tag published since the migration **whose release is not published** — `create-release` refuses one it observes as published (#247) — and an older tag cannot be rebuilt by this workflow at all. There is no procedure for one: `workflow_dispatch` takes only a tag, and carrying the migration onto a branch cut from that tag produces a different commit, which the tag-versus-HEAD guard refuses by design. Ship the fix under a new version instead. `create-release` refuses such a ref before it touches the release, next to that guard, and admits only what `pnpm/action-setup` admits so that nothing it passes can fail in a later job.
- `.npmrc`'s `dangerouslyAllowAllBuilds=true` is gone. pnpm 11 ignores it — `better-sqlite3` was blocked with that line present — and it said the opposite of the `allowBuilds` map that now decides. Two descriptions of one policy, one of them dead.

---

## RELEASE-AUTO-CHAIN — merging the release PR is the whole release (2026-06-11)

- The multi-OS build chains directly off the release-please job via `workflow_call` (`release-build` job gated on `release_created`), in the same workflow run. Tag-triggered chaining is impossible by design: release-please pushes its tag with the default `GITHUB_TOKEN`, and GITHUB_TOKEN-created events never trigger workflows. The `push: tags` and `workflow_dispatch` triggers remain as recovery paths for re-building an existing tag whose release is still a draft. Once it is published, `create-release` refuses (#247): the release has to be converted back to a draft first, which immutable releases do not allow, and superseding it with a new version is then the only path.
- Releases are built as drafts, and one observed as published is refused: `create-release` exits before any cleanup or build when the tag already has a published release (#247). Reusing one meant every later job wrote to something users could see, and `gh release upload --clobber` replaces one asset at a time, so a failure halfway left the public release holding a mixture of old and new assets. The refusal is a snapshot taken when `create-release` runs: a writer can publish the admitted draft mid-run. `publish-release` looks again immediately before it writes and refuses a release it no longer finds as a draft; a publish between that look and its last upload stays outside what either can enforce. Recovering from a defective published release means either superseding it with a new version, or — for a release published before immutable releases were turned on (2026-12-30) — converting that same release back to a draft, which takes it out of public view at once. The next run's `publish-release` deletes every asset the draft carries, then uploads that run's one at a time; a rebuild that fails before it publishes leaves a draft whose assets can be old, new or missing, to inspect. Delete any other draft for the tag first, since the run keeps a draft only when it targets the release's commit, or is the only one of a tag that exists, and refuses otherwise (#270). A run that published the release and then reported failure also lands on the refusal; the release is complete and wants checking, not re-running. release-please creates a DRAFT release (`draft: true`), assets attach to it, and `publish-release` flips it public only when every build succeeded. `force-tag-creation: true` is required with drafts: GitHub defers tag creation for draft releases, which would otherwise break release-please's next version computation.
- The chained caller passes the exact commit SHA (`ref` input) alongside the tag. #250 made it resolved once instead of seven times, in a `resolve` job of its own; #275 moved that resolution into `matrix`, which already checks out the tree to build the job matrices. Every other job checks out the SHA it emits: a tag is a pointer, and one that moved mid-run left the later jobs building a commit the earlier guards had not inspected. `create-release` fails loudly if the tag exists on the remote but points at a different commit than the frozen SHA — GitHub ignores `target_commitish` once a tag exists, so retargeting a release is impossible and refusing to build is the only safe behavior. Where no tag exists yet, the binding is the release's own `target_commitish`, required to equal the frozen SHA on the reused draft and again in `publish-release` before the draft is flipped public: an empty tag lookup is not a pass, since a tag can be deleted between the two checks.
- `contents: write` is granted per job rather than at workflow level, and only to the two jobs that touch the release: `create-release` (the draft) and `publish-release` (its assets and its publication). The workflow declares `permissions: {}` as its baseline, and GitHub sets every permission a map does not list to `none`, so a job added without its own map gets nothing rather than the repository default. The builds run in `build.yml`, called with `contents: read`, and hand their outputs over as workflow artifacts instead of attaching them to the release (#260, #272): no job that runs `pnpm install`, a Cargo build script or the Tauri bundler holds a token that can replace release assets. `publish-release` installs none of the project's dependencies for the same reason — it resolves the artifacts with `scripts/release-assets.ts` under Node's own type stripping, then uses gh, jq and coreutils, and signs the attached files' build provenance with GitHub's `actions/attest`, for which it alone holds `id-token: write` and `attestations: write`. `release-please.yml` grants the same scopes to its call: GitHub refuses a workflow whose called job asks for more than its caller holds. Every checkout sets `persist-credentials: false`, so build code cannot recover the checkout credential; `create-release` and `publish-release` run `gh auth setup-git` before their `git ls-remote`, because that read is otherwise anonymous and would fail if the repository became private. It can still be handed the job token by an action's own default input (#280).
- Build hashes are stamped from `git rev-parse HEAD` of the checkout, never from the event SHA (wrong under dispatch on an older tag).
- release-please's draft (with its curated changelog body) is reused, never deleted/recreated; only duplicate drafts are pruned. Release listing uses `gh api --paginate` (a single 100-entry page would eventually miss the tag's release and duplicate the draft).

---

## RELEASE-VERSION-SYNC — release-please owns every version surface (#64, 2026-06-10)

- The release-please action is invoked in pure manifest mode (`manifest-file` + `config-file` only). `release-type` lives in the config's package block, never as an action input — as an input it selects the simple mode and silently ignores the config's `extra-files` (this is why three releases shipped without propagating versions).
- Every `extra-files` entry is a TYPED updater (`json`/`toml` with a jsonpath) targeting the version value directly. Bare strings are banned in this config: they select the annotation-based Generic updater, a guaranteed no-op on JSON files. `build-version.ts` is not an extra-file — it resolves its version at runtime (env → hub package.json).
- All version surfaces (root + 4 sub-packages + tauri.conf + 3 Cargo.toml) follow the single manifest version. The build-time jq/sed patch in `release.yml` remains as belt-and-braces for tag-dispatched builds.
- Known residual: release-please bumps Cargo.toml but not Cargo.lock; the lock self-heals at the next build (no CI cargo build uses `--locked`).
- Verification contract for any future config change: the open release PR's refreshed diff must list every declared extra-file (`gh pr diff <N> --name-only`) — a green action run alone proves nothing.

---

## HUB-DAEMON-SEA — SEA-aware daemon re-exec + readiness gate (#60, 2026-06-10)

- SEA daemon spawn re-execs the binary with CLI argv (`start --port N`) — the SEA bundle's entry IS cli.ts (footer auto-invokes `main(argv)`), so the existing foreground path provides everything (auth init, DBs, `persistRuntime`, shutdown handlers). No second entry point, no extracted script. `--daemon` is never re-passed (fork-bomb guard, locked by test). Dev mode keeps the compiled `main.js` sibling.
- Readiness is proven, never assumed: the parent polls `runtime.json` until `pid === child.pid` (immune to stale files/pid reuse), then probes `/api/health` on the published TLS endpoint. Success message only after a 200.
- Failure is loud and terminal: child stdout/stderr go to `hub-daemon.log` in the state dir (truncated per start so it can't grow unbounded — superseded: appended to since #133 so a losing start keeps the incumbent's log, and bounded at 10 MB by the hub holding the lock since #525; 0600 — daemon output may leak sensitive details); on child death or 5s timeout the CLI prints the cause plus a bounded log tail (64 KiB read cap) and exits 1. A timeout also SIGTERMs the child via the ChildProcess handle (never a raw pid kill — pid-reuse hazard): exit 1 must mean "no daemon is running".
- Health probes are individually bounded (single `healthTimeoutMs` constant feeding both the fetch AbortSignal and a race timeout) so a socket that accepts but never responds cannot hang the CLI past its deadline.
- Polling/probing logic lives in `daemon-launch.ts` as pure functions + injected-deps loop (no module mocks needed); the cmdStart wiring stays thin glue, untested by design (integration spawn test deferred — heavy and platform-fragile).

---

## DESKTOP-TRANSLUCENCY — Background modes + native window effects (#58, 2026-06-10)

- Three explicit background modes (image / solid / transparent) as per-scope `TerminalProfile` fields resolved through the 4-layer cascade — replaces the implicit "wallpaper set or not" model. Default `image`: with an empty wallpaper it renders solid, reproducing the pre-#58 states with zero profile migration.
- The desktop window is **built** for the background it is asked for, and a background that needs the other window lands at the next launch (Tauri: transparency is creation-time-only). See-through keeps the `transparent: true` window and lets CSS paint opacity in the other modes; a Windows material needs the opposite, because DWM paints Mica and Acrylic for a window and skips one carrying per-pixel alpha — which is why, while the window was transparent for good, the materials looked alike and none saw through (#62). Rebuilding the window under a running app was tried and rejected: the page it replaced could not close its hub relays, so a few changes of background exhausted them; the app ends with its last window, so the swap had to hold an exit back; and a rebuild caught mid-boot left a half-built page. The desktop keeps the asked-for background in `window-background` beside its configuration, since the window must be built before there is a hub to ask. Trade-off accepted: ~8× GPU power on macOS even for opaque content (tauri-apps/tauri#15471, open upstream) — macOS is not a tested distribution target; the mitigation, a macOS-only opt-out taking effect at the next launch like every other change of surface, is built only if real users report battery issues or upstream fixes the compositing path.
- `macos-private-api` feature accepted (required for macOS transparency) — App Store distribution is excluded by design (GitHub Releases only).
- The desktop single-instance lock lives at `/tmp/lasterm-<uid>/` on Unix and `%LOCALAPPDATA%\lasterm\runtime\` on Windows. The property is one path per user per host **whatever launched the app**, which is why `XDG_RUNTIME_DIR` cannot select it: a bare shell may not export it, so a launch from a desktop session and one from a terminal would take different paths and both become primary. `/tmp` is safe for this because its sticky bit lets only an entry's owner rename or remove it, and `$TMPDIR` on macOS is rejected for the same reason as `XDG_RUNTIME_DIR` — it is per-session. **This choice depends on the App Store exclusion above**: a sandboxed macOS application cannot write `/tmp`, so if that decision ever reverses, this one reverses with it.
- Window effects follow the active pane's scope like the window-wide wallpaper. The picker offers what the platform can actually paint: see-through, Mica and Acrylic on Windows 11, the vibrancy variants on macOS, nothing on Linux (compositor-dependent alpha only). `auto` and `blur` are gone from it — `auto` hid which material you would get, and blur is the legacy accent, drawn into the window rather than behind it, with documented drag and resize lag on 22621+. Stored values still resolve, so a profile carrying either keeps working. Unknown mode/effect values degrade at the render boundary (mode→image, effect→none) — there is deliberately no value validation in the hub resolve path.
- OS detection via `tauri-plugin-os` (canonical upstream surface) rather than a hand-rolled Rust command or registry-reading crate.
- The native effect follows WHAT IS DISPLAYED: useWindowEffects consumes a single `displayedEffectState` derived from useActiveWallpaper's displayed background (resolved, cached, or fallback) — no resolution/scope boolean gating; an effect can never outlive the painted background. IPC is latest-wins, serialized, with mandatory re-apply after stale completions and clearEffects only when an effect was actually applied.
- REST bodies for profile writes are camelCase only; snake_case exists solely in config.toml (algorithmic conversion at the file boundary — no lookup table to maintain).
- Settings UI: the mode selector is visible in ALL runtimes (per-scope server-side setting honored by desktop clients; "(desktop only)" hint in browsers); the effect picker is Tauri-only and hidden on Linux (no native effects there). No "None" wallpaper tile — the grid only picks which image; removing the wallpaper is expressed by switching the mode to Solid.
- Capability hygiene: `core:window:allow-set-effects` + `os:allow-platform` + `os:allow-version` granted minimally to the main window (narrowest set for the two plugin-os calls used), locked by a config regression test.
- Public asset embedding is token-gated: `/public/*` serves `Cross-Origin-Resource-Policy: cross-origin` ONLY when the URL carries the per-boot asset token (`?asset_token=`, constant-time compare), distributed via the authenticated `GET /api/assets/token`. The desktop webview (`tauri://localhost`) needs cross-origin embeds; without the token, assets stay same-origin-protected against drive-by localhost embedding. `GET /api/fonts` and `GET /api/wallpapers` now require auth (their responses carry signed URLs).

---

## MULTICLIENT-SYNC — Multi-client channel sync & SSH reconnect (2026-06-05)

- CHANNEL_CREATED broadcast: new channels are announced to all connected clients via a CHANNEL_CREATED message carrying the full channel payload (status live, resolved display title) so observers add the channel without a manual refresh; the web client filters by active host and dedupes by channel id.
- Consistency invariant: the hub persists the channel row to meta.db before broadcasting CHANNEL_CREATED and before sending SPAWN_OK (synchronous, no await between), so the spawning client's post-SPAWN_OK fetchChannels always observes the new channel in the REST snapshot. Observer clients whose fetchChannels is already in flight are covered by in-flight reconciliation: channels added via CHANNEL_CREATED during a fetch are preserved when the (pre-creation) REST snapshot resolves.
- fetchChannels generation guard: fetchChannels captures a monotonic generation counter before any I/O and commits all state (channels, groups, error, loading) in a single block behind a post-await generation check, so a slow stale fetch can never overwrite newer state or clobber error state.
- SSH reconnect passphrase policy: reconnect uses a cache-only passphrase callback that returns the cached passphrase for an encrypted key (non-interactive, never prompts the UI) and evicts expired entries on access, consistent with the interactive TTL policy.

---

## LOGGING-DAEMON — Unified per-channel logging + Windows daemon mode (2026-03-21)

- Log granularity: per-channel (1 JSONL file = 1 terminal tab), correlates directly with spool.db (output) and meta.db (metadata) by channel_id
- Format: JSONL with relative offset `t` (ms since channel creation), first entry stores absolute `created_at` ISO 8601 for wall-clock recovery on reattach
- Hub global log: hub.jsonl with ISO 8601 timestamps for events not tied to a channel (startup, auth, config)
- Agent stderr routing: process-global → hub.jsonl (multi-channel/daemon). Exception: stdio mode (single-channel) → attribute to the sole channel's log
- Hub always sets `src:"agent"` on agent entries (prevents log injection from agent-controlled data)
- LOG protocol message: new AgentToHub::Log(channel_id, level, msg) for agent diagnostics — NOT a replacement for OUTPUT (PTY data)
- Daemon logging fallback: agent in daemon mode writes to file when no hub is connected to capture stderr
- Config [logging] in config.toml: level (trace..error), output (stderr/file/both), max_age_days (default 30), max_size_mb (default 50 per channel)
- GC: delete channel log files older than max_age_days at hub startup, AFTER daemon reattach (active channel set must be built first — PRE-04)
- max_size_mb: stop writing when exceeded (no rotation), log warning to hub.jsonl
- Lazy open/close file handles: no persistent WriteStream, open/write/close per batch (avoids file handle exhaustion at 100+ channels)
- hub.jsonl runtime rotation: check size before each write, if >10MB rename to .old and start fresh
- File permissions: 0o600 (owner read/write only) on all log files
- HubLogger serialized writes: single writer task/mutex to prevent interleaved JSON lines
- Daemon reattach: reopen existing channel log in append mode, read first line's `created_at` to recover offset baseline
- Windows daemon: tokio NamedPipeServer at `\\.\pipe\lasterm-agent-<username>`, cfg-gated (no trait abstraction)
- Named pipe ACL: SecurityDescriptor restricting access to current user SID (defense layer 1)
- Auth token on daemon connections: hub sends AUTH with token on connect, agent rejects after 5s timeout if invalid (defense layer 2, works on both UDS and named pipe)
- Cross-platform signals: tokio::signal::ctrl_c() replaces Unix-only SIGTERM/SIGINT for daemon shutdown
- Log search API: GET /api/logs/channels/:channelId and /api/logs/hub with query params (level, from_t, to_t, search, limit)
- Log search UI: LogViewer.vue component with level/source/text filters, lazy load pagination
- ConPTY stdout leak fix (pre-requisite): SetHandleInformation(stdout, HANDLE_FLAG_INHERIT, 0) in agent main.rs prevents conhost.exe from inheriting protocol pipe
- Integration test stderr: Stdio::inherit() instead of Stdio::piped() — piping without reading fills OS buffer and deadlocks tracing subscriber

---

## RUST-AGENT — Full Rust agent rewrite (async-xpty + lasterm-agent) (2026-03-21)

- New public crate async-xpty: direct OS APIs (nix + windows-sys), not a fork of portable-pty (sync-only, broken v0.9.0)
- Full agent scope (all 17 message types, daemon mode, elevation, snapshots, process title) — not MVP subset
- MessagePack serialization: rmp-serde to_vec_named() for map format (struct-as-array was flagged by 3/3 LLMs as blocker)
- Secrets: zeroize crate (Rust optimizer removes naive String::clear())
- Unix PTY: TIOCSCTTY required for Ctrl+C to work in child process
- ConPTY: HPCON passed as value to UpdateProcThreadAttribute (not pointer to value) — root cause of all prior ConPTY issues
- ConPTY pipes: no SECURITY_ATTRIBUTES (non-inheritable) — inheritable handles cause cmd.exe to inherit agent stdout
- PSEUDOCONSOLE_INHERIT_CURSOR: skip initial cursor position query (prevents DSR deadlock)
- DSR response: pre-emptive \x1b[1;1R sent immediately + detection in output stream
- Agent CLI: --stdio (default), --daemon, --socket flags. The Node agent's --buffer-per-channel and --buffer-global were never applied by the Rust agent, and are gone before the first release
- OS-assigned port by default; an explicit port may retry on EADDRINUSE and the actual port is written to runtime.json
- Desktop reads runtime.json only (no hardcoded-port fallback)

---

## DESKTOP-LAUNCH — Desktop/Tauri launch fixes + shell discovery (2026-03-19)

- CSP disabled for Tauri webview (was blocking IPC + inline styles) — acceptable for local-first, permissive CSP deferred
- DevTools gated on `#[cfg(debug_assertions)]` — release builds don't auto-open
- Agent binary resolution: SEA mode uses co-located binary via `resolveAgentBinaryPath()`, dev mode uses `../../../agent/dist/main.js`
- PTY on Windows SEA: embed both `pty.node` (winpty) AND `conpty.node` (conpty) — node-pty auto-selects
- Default shell: `process.env.COMSPEC ?? "cmd.exe"` on Windows, `process.env.SHELL ?? "/bin/sh"` on Unix
- Shell discovery: parse `/etc/shells` on Unix (POSIX, works Linux+macOS), dedup by basename
- Shell discovery Windows: probe PowerShell Core, Windows PowerShell, cmd.exe, Git Bash, WSL distros
- Auto-seed launch profiles on first boot (idempotent, async non-blocking)
- Windows Terminal import: parse `settings.json` from `%LOCALAPPDATA%\Microsoft\Windows Terminal\`

---

## AUD-P0-SEC — P0 Security Audit Fixes: CORS allowlist, SSH TOFU, custom_command validation (2026-03-18)

**Status:** superseded as a whole, as a record of what was fixed in March 2026 rather than of what holds now. Host keys: `docs/SECURITY.md` §3.3 and ROUTE-BOUND-HOST-TRUST (2026-10-02). Allowed origins: `cors_origins` in `docs/CONFIG_REFERENCE.md` (the desktop's two origins by default, plus the hub's own `https://localhost:<port>` and `https://127.0.0.1:<port>`).

- CORS: configurable origin allowlist via [server] cors_origins in config.toml, wildcard port matching
- CORS default: localhost + 127.0.0.1 any port + tauri://localhost + http://tauri.localhost
- CORS: strict ^...$ regex anchoring to prevent subdomain bypass
- custom_command: character ALLOWLIST [a-zA-Z0-9/\\._ :-], ASCII-only, absolute path
- custom_command: binary path only (no args), agent uses spawn with shell:false
- SSH TOFU: auto-accept first connect, reject+prompt on mismatch (30s timeout)
- SSH fingerprint: SHA256:<base64> format (OpenSSH compatible), self-hash raw key buffer
- SSH mismatch: HOST_VERIFY with promptId ULID + HOST_VERIFY_RESPONSE, pendingHostVerify Map
- SSH mismatch detection: explicit verificationState flag (lastKeyVerification.mismatch), not error text
- Bug fix: agent guard was `agent !== sshAgent` (wrong on first connect when agent=undefined); fixed to `agent != null`
- Review finding F-001 deferred: trust_once/trust_permanent both persist fingerprint (UI only exposes trust_permanent)

## PKG — Full Packaging Pipeline: SEA Binaries + CI + Auto-Deploy + Tauri (2026-03-13)

**Status:** superseded in part. The desktop's auto-updater was removed: see DESKTOP-UPDATES (#645).
The hub embeds no SQLite addon any more: see NODE-SQLITE (#893).

- Two separate SEA binaries: lasterm-agent (node-pty) + lasterm-hub (better-sqlite3)
- Hub finds agent binary in same directory or PATH (sea-agent-resolver.ts)
- Node SEA assets + getRawAsset() + process.dlopen() for native addon loading
- --experimental-sea-config + postject workflow (Node 20+ compatible)
- Agent: node-pty external (extracted to cache dir at startup)
- Hub: better-sqlite3 external (same pattern)
- Web UI embedded as static-manifest.json SEA asset, served in-memory by Fastify
- Hub SQL migrations embedded inline via esbuild plugin (no filesystem reads at runtime)
- Host os/arch: nullable fields with auto-detect fallback (migration 012, uname + PROCESSOR_ARCHITECTURE)
- Auto-deploy: best-effort, SshAgentDeployOptions opt-in, SFTP fastPut for large binaries
- Binary cache: ~/.local/state/lasterm/binaries/lasterm-agent-{os}-{arch}
- sshExec utility: generic SSH command execution with configurable timeout
- checkRemoteAgent: which/where first, then common paths fallback
- CI: 3-job pipeline (build-web → build-sea 5-platform matrix → release), GitHub Releases
- Tauri v2: hub as sidecar (no glue layer), webview loads the published TLS endpoint
- System tray (show/quit), auto-updater (pubkey placeholder), shell plugin for sidecar

---

## ELEV-CONFIG — Configurable Elevation Methods + Passwordless-First Flow (2026-03-13)

- ElevationMethod includes 'custom' option for user-defined elevation commands
- Custom elevation: command receives '-- shell args...' suffix, no askpass flow
- Passwordless-first: try without password → SPAWN_ERR → prompt → retry
- Config cascade: global (config.toml) → per-host (meta.db)
- Methods: sudo, doas, pkexec (Linux/macOS), gsudo (Windows), custom (all)
- sudo -H flag fixes HOME issue (replaces -E alone)
- customCommand added to AgentSpawnMessage for agent-side custom elevation
- _sendSpawnAndWait extracted in session-manager for spawn retry pattern
- Migration 010: elevation_method + custom_command columns on hosts with CHECK constraint
- Per-OS custom commands: customCommandLinux/Darwin/Windows (not single customCommand)
- Custom ElevationCategory.vue: 3 OS sections, custom command field disabled unless method=custom
- Migration 011: elevated + elevation_method columns on channels (restart preserves elevation)
- restartChannel: two-step elevation flow mirrors handleSpawn (cache → passwordless → prompt)

---

## launch-profiles — Launch Profiles — Windows Terminal-style named launch configurations with elevation (2026-03-12)

- LaunchProfile as first-class entity in meta.db (not config.toml) — relational queries, CRUD API, FK references
- Dual-layer visibility: supported_os auto-filter + host_launch_profiles join table (pin/hide/default)
- Seed pattern: profile copied into channel at spawn time, not inherited live
- Variable expansion: one-pass left-to-right, agent-side, shared implementation
- Elevation: hub-centric credential management — collect (Web UI modal) → store (hub cache) → deliver (spawn msg) → execute (agent ASKPASS/gsudo)
- Linux/macOS elevation: sudo -A + ASKPASS script (password never in PTY stream)
- Windows local elevation: gsudo + UAC caching (no password from hub)
- Windows SSH elevation: NOT SUPPORTED MVP — deferred to agent packaging (CreateProcessWithLogonW)
- Reuse AUTH_PROMPT with promptType: 'elevation' (no new message types)
- Profile names: COLLATE NOCASE (case-insensitive uniqueness)
- Command palette prefix: ~ for profiles (# already used for channels)
- Shell validation: block ;|&$`, allow () for Windows paths
- Env masking: sentinel ******** preserved on PUT (no round-trip clobber)
- Migration 009: dual-source (hosts.default_shell + config.toml), per-host wins default slot

---

## TITLE-HUB-RESOLVE — Move title resolution from client to hub (2026-03-11)

- Hub resolves displayTitle using resolveChannelDisplayName (shared) — single source of truth
- displayTitle is computed (not stored in DB) — derived from title + dynamicTitle + processTitle + config
- Hub broadcasts displayTitle in TITLE_CHANGE/PROCESS_TITLE/ATTACH_OK messages
- Client uses channel.displayTitle everywhere — removes mode logic from 6 locations
- liveDynamicTitle (xterm.js local) stays as optimistic override in useTabTitle for active terminal only
- Config change (title section) triggers re-resolution of all active channels' displayTitles via broadcastDisplayTitles()
- ConfigResolver injected as optional 4th param to SessionManager constructor (null-safe)
- ChannelState tracks dynamicTitle/processTitle/displayTitle in memory (not stored in DB)
- handleAttach backfills ChannelState from DB on first attach (hub-restart scenario)
- notifyChannelRenamed() on SessionManager for F2 rename → displayTitle recompute + broadcast
- PUT /api/config/ui checks for 'title' key → calls sessionManager.broadcastDisplayTitles()
- F-002 fix: pendingAuthPrompts tracks clientId, cleaned on removeClient + shutdown
- F-003 fix: buildSshConnectConfig extracted in ssh-agent.ts (DRY for SshAgent.start + _testSshConnectivity)

---

## TEST-CONNECT-WS — Refactor test connectivity REST→WS via TEST_CONNECT message (2026-03-10)

- WS-only TEST_CONNECT replaces REST /api/hosts/:id/test and /api/hosts/test — single auth path
- TEST_CONNECT reuses AUTH_PROMPT mechanism from SPAWN for interactive password/passphrase prompting
- Lightweight SSH test (ssh2.Client ready event) — no agent spawn, no HELLO handshake
- REST routes and testSshConnectivity fully removed (no fallback)
- Unsaved hosts use generateId() as temporary hostId for WS correlation
- CLI cmdHostTest removed (can't do interactive auth via CLI)
- _buildPromptAuth extracted as DRY helper in SessionManager

---

## SSH-AUTH-PROMPT — SSH key passphrase + password prompting via AUTH_PROMPT/AUTH_PROMPT_RESPONSE (2026-03-10)

**Status:** one point superseded by MULTICLIENT-SYNC — a key's passphrase is cached for a limited
time, so a reconnect needs no prompt; it is no longer used once and dropped. The rest still holds.

- AUTH_PROMPT/AUTH_PROMPT_RESPONSE protocol messages (same pattern as HOST_VERIFY)
- SshAgent takes AuthPromptFn callback (DI) — hub provides WS-based impl
- Detect encrypted key via PEM header before connect (proactive prompt)
- Secret never stored — used once for ssh2 connect, then GC'd
- Keytar/OS keychain deferred to P1 (Tauri desktop only)
- pendingAuthPrompts keyed by hostId (one prompt per host at a time), 60s timeout
- AuthPromptDialog centered modal (not bottom-right like WriteRequest), 60s countdown, Enter/Escape keys
- F-001 fix: validate apr.secret type+length in ws-handler (OWASP input validation)
- F-004/F-005 deferred to TODO (L priority, single-user mitigates risk)

---

## SC-23 — Host Groups as First-Class Entities (2026-03-09)

- host_groups table is global (not per-workspace) — same as current behavior
- ON DELETE SET NULL on FK — deleting group moves hosts to ungrouped
- Collapsed state stays localStorage (per-device UI pref, not worth syncing)
- Migration 007 creates table + FK column; migrateHostGroupData() auto-migrated existing host_group strings at startup. Both went before the first public release, with the host_group column, which the baseline schema no longer has (STORAGE.md § 9.3)
- DAL methods named listHostGroupEntities/getHostGroupEntity/deleteHostGroupEntity to avoid collision with existing string-based methods (legacy cleanup deferred)
- API: /api/host-groups CRUD + /reorder replaces old /api/hosts/groups/:name routes
- PUT /api/hosts/reorder body changed from group (name string) to group_id (ULID)
- Frontend: hostGroups ref populated via fetchHostGroups API, auto-called from fetchHosts
- useHostGroups composable: sections from hostsStore.hostGroups (DB-backed), collapsed by ID in localStorage, empty groups visible
- RailContextMenu.vue: right-click rail background → "Add host" / "Add group"
- DnD cross-group: drop host on group header moves to that group, drop on ungrouped removes from group
- Group reorder via DnD persists to DB (reorderHostGroups API), no more localStorage for group order

---

## SC-22 — Host group DnD reorder in host rail (2026-03-09)

**Status:** partly superseded by SC-23 — group order is stored in the database, not localStorage.
The drag-and-drop mechanics below still hold.

- localStorage-based group ordering (not API) — host rail groups are derived from host.hostGroup strings, not ChannelGroup entities. Existing PUT /api/groups/reorder is for channel groups per host, not rail sections
- HTML5 DnD with text/x-lasterm-group dataTransfer type — same pattern as SC-21 tab reorder
- Splice index adjustment for forward drag: insertIdx = toIdx > fromIdx ? toIdx - 1 : toIdx (same pattern as TabBar.vue)

---

## SC-21 — Tab DnD reorder in tab bar (2026-03-09)

- Client-side only — no server API for tab order (localStorage via useLayout persist)
- dataTransfer type 'text/x-lasterm-tab' distinguishes tab DnD from pane DnD
- Reuse existing getDropInsertIndex() and CSS drop indicators
- reorderTab(from, to) splices tabs.value — existing watch auto-persists
- Guard against drag-during-rename (editingTabIndex check in onTabDragStart)
- toIndex adjusted by -1 when dragging right (removal shifts indices)

---

## UX-11 — Connection Experience (2026-03-09)

**Status:** one point superseded by PALETTE-SHORTCUT — the palette opens with Ctrl+Shift+P, and
Ctrl+K is left to the shell. The rest still holds.

- Fuzzy matching: custom scoring (~40 lines), no external dep, char-by-char (no regex on user input)
- Quick connect parser: char-by-char for IPv6 bracket detection, ssh:// prefix support
- Modal tabs: Vue component-level (no router), v-show for state preservation, full ARIA (tablist/tab/tabpanel with id linkage)
- Recent items: localStorage-backed composable (useRecentPaletteItems), max 8, MRU eviction, graceful degradation
- Keybinding: Cmd+K/Ctrl+K replaces Ctrl+P/Cmd+P
- Prefix filters: single-char (> @ #), stripped from query before fuzzy match
- UI-only: no schema/protocol/API changes
- sshPort type: number|undefined (not number), placeholder "22", omit from API when empty
- Auth method UX: watcher clears sshKeyPath on switch away from "key"
- Host preview: previewInitials computed (first 2 chars uppercase), emoji support
- Connection string display: formatConnectionString shared utility (DRY), used by both palette descriptions and rail subtitles
- Fuzzy scoring hierarchy: EXACT(1000) > PREFIX(500) > SUBSTRING(200) > FUZZY(10+boundary bonus)
- Review fixes: ARIA id/aria-controls/aria-hidden linkage, SC-05 invalid port splits host from port, explicit port 0 check

---

## WALLPAPER — Configurable terminal wallpaper with cascade (2026-03-08)

- Wallpaper fields in TerminalProfile (cascades via existing 4-layer system)
- Upload to ~/.config/lasterm/wallpapers/, served at signed /public/wallpapers/ URLs (same pattern as fonts)
- Cover only (no contain/tile), blur 0-20px, dim 0-100%
- Layer stack: wallpaper-bg (z0) → wallpaper-dim (z1) → terminal (z2) → tint (z3)
- Upload validation: jpg/jpeg/png/webp/gif/avif, max 10MB via @fastify/multipart
- GET /api/wallpapers, POST, and DELETE require auth; thumbnail/runtime URLs append the per-boot asset token
- Path traversal: basename + directory containment
- X-Content-Type-Options: nosniff on static wallpapers route
- Cache-busting ?t=timestamp plus asset_token on wallpaper URLs
- useWallpaper composable: profile ref → wallpaperStyle + dimStyle computeds
- TerminalPane z-index: wallpaper-bg(0) → dim(1) → terminal(2) → tint(3)
- WallpaperCategory.vue: picker grid + upload + blur/dim sliders + scope override

---

## UX-09 — Settings Panel — Config Cascade UI (2026-03-08)

- D1: Global config persisted to config.toml (4-layer cascade preserved, no 5th layer)
- D2: Comment-preserving round-trip via @rainbowatcher/toml-edit-js (supersedes original D2)
- D3: Absorb existing AppearancePanel into Settings Panel (Appearance category)
- D4: @iarna/toml for parsing (read), @rainbowatcher/toml-edit-js for writes
- D5: Single GET /api/config/cascade endpoint returns all 4 layers + resolved
- D6: UiConfig (tabs/panes/search/startup) Global scope only — not cascaded to host/channel
- D7: Keybindings = read-only grouped list for MVP (no editor, no conflict detection)
- D8: Schema-driven categories (settingsSchema registry, generic CategoryContent renderer)
- D9: Input validation — whitelist known TerminalProfile/UiConfig keys, reject unknown
- D10: 500ms debounce on all setting mutations
- D11: Auto-fallback to Global tab when host/channel removed
- D12: Create config.toml on first write if missing
- D13: @rainbowatcher/toml-edit-js (303KB WASM) for comment-preserving config.toml writes
- D14: appearance.json absorbed into config.toml [appearance] — single portable config
- D15: autoSwitch via prefers-color-scheme (system) — no manual day_start/night_start

---

## UX-07 — Host Customization & Visual Profiles (2026-03-07)

- Visual profile stored in hosts.profile_json (no DB migration)
- Presets + resolvePreset() in web package, NOT shared
- Banner position fixed between pane header and terminal content
- Tint via CSS ::after pseudo-element with will-change: opacity
- No detectPresetFromProfile() — preset stored explicitly
- hostId prop passed through PaneLayout → TerminalPane for per-pane visual profile

---

## UX-05 — Notifications (2026-03-07)

- BELL + NOTIFICATION: new protocol messages (agent→hub→UI), camelCase interfaces
- Agent throttle: BELL 1/100ms, OSC9 1/500ms per channel via timestamp comparison
- Hub rate limit: BELL 10/sec, NOTIFICATION 5/sec per channel via sliding window
- OSC 9 sanitization: strip control chars, strip HTML tags, truncate 256 chars, trim
- Sound serving: @fastify/static at /public/sounds/ (same pattern as /public/fonts/)
- Notification store: shallowRef<Map> with replace-on-mutate for Vue reactivity
- Activity detection: UI-side only, newline counting in OUTPUT data, debounced
- Desktop notifications: Notification API tag-based grouping, 5s window
- Bell sound: system (AudioContext 800Hz sine), custom (Audio element), mute
- Scroll modes: auto (threshold-based), alwaysBottom, alwaysResume
- UnreadLinesBar: 999+ cap, mark-as-read + jump buttons
- Badge clear: only via scroll behavior (markRead/jump/naturalScroll), NOT on tab switch alone

---

## UX-03 — Host Management (2026-03-07)

- Migration 006: 6 new columns with defaults, backfill sort_order per-group using rowid
- listHosts ordering: local first, then sort_order ASC (it also sorted by the host_group string, until that column went before the first public release)
- Label regex updated to allow dots: /^[a-zA-Z0-9._-]+$/ per INV-02
- SSH config parser: manual (no dependency), supports Host/HostName/Port/User/IdentityFile/ProxyJump
- Batch import: atomic transaction, 409 with conflicting_labels array on conflict
- Route ordering: static routes before parameterized :id routes in Fastify
- Duplicate host: -copy suffix, auto-increment, cannot duplicate local
- sortedHosts computed: use server order directly (no client re-sorting)
- Host groups: collapse state persisted in localStorage (lasterm:collapsed-host-groups)
- HostRail: DnD via HTML5 drag/drop, reorder API call + fetchHosts on drop
- BatchImportModal: snake_case wire → camelCase conversion, ProxyJump auto-check, 409 conflict display
- HostRailSettings: singleton composable with localStorage persistence (lasterm:host-rail-settings)
- Rate limiting: in-memory sliding window 5/60s on test connection endpoints (INV-11)

---

## UX-04 — Scrollback Search (2026-03-07)

- @xterm/addon-search ^0.16.0 via pnpm catalog
- Decoration colors from CSS vars: --nt-search-highlight, --nt-search-highlight-active with yellow/pink fallbacks
- Match count via SearchAddon.onDidChangeResults event
- Regex validation client-side before passing to SearchAddon
- SearchAddon loaded after term.open() + fitAddon.fit() per INV-09
- SearchOverlay positioned absolute within TerminalPane
- 3 position variants: top-right, bottom-right, bottom-bar
- Ctrl+Shift+F via terminal.attachCustomKeyEventHandler
- Alt+C/R/W shortcuts via useSearchShortcuts composable
- Scrollbar markers: native xterm.js overview ruler (overviewRulerWidth: 15)
- scrollbarMarkers in TerminalProfile (default true)
- Multi-pane search: useMultiPaneSearch with PaneSearchHandle registry via provide/inject
- collectTerminalChannelIds: layout tree walk, skips vacant nodes
- Cross-pane navigation with wrap-around, skip zero-match panes
- Scope toggle visible only when countPanes > 1
- shallowRef for handle registry
- Search history: localStorage lasterm:search-history, MRU order, dedup by query+regex
- SearchConfig: position, highlightOnClose (clear/fade/persist), historySize. It also had a scrollbarMarkers, which Settings wrote and no terminal read; removed in #614, the TerminalProfile key being the setting. A `[search] scrollbar_markers` left in config.toml is no longer read: that carry-over went before the first public release
- Hub [search] section parser with DEFAULT_SEARCH_CONFIG
- highlightOnClose=fade uses 300ms setTimeout before clearDecorations
- getDecorationColors always returns matchOverviewRuler (transparent when disabled)
- historySize as MaybeRef<number> for reactive config

---

## UX-02 — Terminal Title / OSC 0/2 (2026-03-07)

- Dual approach: UI parses OSC locally for instant display (INV-04), agent sends TITLE_CHANGE to hub for DB persistence (INV-05)
- sanitizeTitle in shared/src/sanitize.ts: strips HTML tags (/<[^>]*>/g), strips C0/C1 control chars, trims, truncates to 256 — defense-in-depth (both agent and UI sanitize)
- Tag content preserved during HTML strip (e.g., `<script>alert(1)</script>vim` → `alert(1)vim`) — safe because Vue renders via .textContent, not innerHTML
- Agent debounce: per-channel 100ms last-write-wins timer for TITLE_CHANGE emission (INV-07)
- Hub debounce: per-channel 100ms last-write-wins timer for dynamic_title DB writes (INV-08), but broadcasts to UI immediately
- Empty OSC title suppressed (not sent as TITLE_CHANGE) per INV-09
- Migration 005-dynamic-title.sql: ALTER TABLE channels ADD COLUMN dynamic_title TEXT DEFAULT NULL
- dynamicTitle added to Channel entity + UiAttachOkMessage for reconnect recovery (SC-02)
- HeadlessTerminal.onTitleChange exposed for agent subscription, PtyManager.onTitleChange(channelId, cb)
- useTabTitle composable: INV-01 priority chain — custom > live dynamic > stored dynamic > fallback
- Title stack in useTerminal: max 5 entries, empty titles skipped, top of stack = currentDynamicTitle (SC-05)
- resolveTabLabel updated to accept dynamicTitle in channel objects
- TITLE_CHANGE WS handler in session store routes to channelsStore.setDynamicTitle
- ChannelItem shows dynamicTitle without prefix (SC-15)
- truncateTitle: 3 positions (end/middle/start), U+2026 ellipsis, default maxLength 50
- useWindowTitle: formatWindowTitle with {prefix},{host},{title},{channel},{shell} tokens, trailing/leading separator trimming, debounced 100ms
- TitleConfig interface: source, fallback, fallbackCustom, maxLength, truncation, prefix, windowTitle, windowFormat
- Hub [title] section parser with DEFAULT_TITLE_CONFIG, exposed via UiConfig
- resolvedTitle exposed from useTabTitle for window title composition (raw, no prefix/truncation)
- Prefix prepended BEFORE truncation (counts toward char limit), sidebar excluded from prefix
- Reset Title to Dynamic: clears channel.title via PATCH null, TabContextMenu enabled when isCustom
- clearTitle action in channels store wraps renameChannel(id, null)
- TitleConfig.source='static' disables dynamic titles, TitleConfig.fallback controls fallback strategy (channel/shell/custom)

---

## UX-01 — Tab Actions, Split Panes & Welcome Tab (2026-03-07)

**Status:** one point superseded by ENDED-TERMINALS — every ended terminal gets the exit overlay,
with Restart and Close, not only a direct process, and closing it asks no second question.

- TabContextMenu: Teleport to body, click-outside listener, fixed positioning from event coords
- Close actions (closeOthers/closeToRight/closeAll): vacate panes in other tabs, tabs stay open (never removed)
- vacateAllPanesInTab: walks layout tree, replaces all terminal nodes with vacant
- closeAll accepts optional exceptWelcomeId for welcome tab protection (INV-06)
- Vacant nodes carry unique id (generateId()) to distinguish multiple vacant slots in same tree
- vacatePane replaces terminal node in-place with vacant (preserving split structure)
- rearrangeVacant collapses parent split. A root vacant has no sibling: "Close Pane" on it closes the tab, as the tab's × does (#405). INV-04 still holds: that is the user closing the tab, never the tab closing on its own
- The vacant picker offers only detached channels, shown in no pane of any tab (EFF-03); it offered every live channel of the host, which put the same terminal twice in one tab
- onClosePane no longer kills terminals — INV-03 compliance (detach, never kill)
- countPanes exported as standalone function for max-4-pane enforcement (INV-02)
- Welcome tab: per-host, enforced via transaction (clears previous before setting new), migration 003
- Star icon: Unicode ★ with --nt-accent color in both TabBar and ChannelItem
- Cross-tab DnD: vacate-first strategy prevents duplicate channelId in same-tab moves
- DnD: paneId-based targeting for precise node replacement in tree, header as drag handle
- DnD: 5 drop zones (left/right 25%, top/bottom 25%, center 50%)
- Configure Command: migration 004 (icon, args, direct_process columns added to channels)
- SPAWN message extended with args/directProcess; agent PtyManager honors in pty.spawn
- POST /api/channels/:id/restart: kills + re-spawns with saved config
- Exit overlay for directProcess channels: Restart / Configure Command / Close buttons
- Channel sidebar: context menu inline in ChannelItem (no separate component — reduces indirection)
- Open in Current Tab: uses replaceChannelId to swap active tab content
- ConfirmDialog: generic reusable component with "Remember for host" / "Remember globally" checkboxes
- Remember preferences: localStorage lasterm:skipConfirm* keys with explicit actionKey (not title parsing)
- Config sections: [tabs] [panes] [channels] [startup] in config.toml
- Config defaults: confirmCloseAll=true, confirmCloseOthers=true, maxPanes=4, autoOpenWelcome=true
- Welcome endpoint cross-host check: verifies channel.hostId matches path param host ID

---

## UX-06 — Theming & Color Schemes (2026-03-07)

**Status:** one point superseded by UX-09 (D14) — appearance settings live in `config.toml`
under `[appearance]`, not in `appearance.json`. The rest still holds.

- CSS custom properties as single source of truth for all chrome colors (--nt-* prefix, 48+ vars in 3 tiers)
- Theme files on disk (~/.config/lasterm/themes/), not DB — portable, git-friendly
- 11 bundled presets (7 dark, 4 light), copy-if-missing strategy. The built-in default stays
  catppuccin-mocha; a new installation of a release build gets a `config.toml` that names the neutral pair,
  lasterm-dark and lasterm-light, and follows the system (#1378)
- AppearanceConfig = global only; theme NAME = per-host via TerminalProfile cascade
- AppearanceConfig persisted in appearance.json (not config.toml) — simpler read/write
- Theme name validation: /^[a-z0-9-]+$/ with path traversal prevention in get/delete
- LastermTheme = colors (22 terminal) + ui (15 chrome), validateTheme returns {valid, errors[]}
- BUNDLED_THEMES as Record<string, LastermTheme> in shared/themes/index.ts
- ThemeManager uses fs/promises (async), ThemeError for structured errors
- Terminal theme propagation via callback Set in theme store — toXtermTheme() + onTerminalThemeChange()
- Per-host theme override: useTerminal checks profile.theme, resolves from availableThemes (SC-03)
- Live preview hover debounced via requestAnimationFrame (INV-08)
- setTheme() disables autoSwitch when enabled (SC-14)
- AppearancePanel as Teleported right-side slide-out panel (480px) with overlay backdrop
- ThemeEditor: deep watcher on draft colors with rAF debounce for live preview
- useAutoSwitch composable with matchMedia listener, onScopeDispose cleanup
- Opacity via --nt-*-alpha CSS vars + rgba(var(--nt-*-rgb), var(--nt-*-alpha)) pattern
- Scrollbar: --nt-scrollbar-width CSS var, style thin/wide/hidden
- deepMerge generic constraint relaxed to T extends object (was Record<string,unknown>)

---

## AGENT-DAEMON — Standalone agent daemon with UDS/named pipe transport (2026-03-06)

**Status:** partly superseded by RUST-AGENT — the daemon is the Rust agent, not a Node `net`
server. The socket paths, the framing and the reconnect messages below still hold, and
last-connection-wins now applies only once a connection has authenticated, and only among the
connections of one hub (HUB-IDENTITY).

- Node.js net module for cross-platform socket transport (UDS + named pipes, same API)
- Socket path per-user: $XDG_RUNTIME_DIR/lasterm/agent.sock (Linux) / \\.\pipe\lasterm-agent-<username> (Windows)
- Socket probing for agent discovery (net.connect then close) — no PID file for liveness
- Hub auto-starts agent as detached process (spawn + unref) if socket not found
- --daemon (new, socket) / --stdio (unchanged, kept for SshAgent until Phase 2)
- Same MessagePack framing over socket as over stdio — only transport layer changes
- AGENT_CHANNEL_STATE + CHANNEL_STATE_END messages for reconnect reconciliation
- Output buffering: configurable per-channel cap (1MB default) + global cap (20MB default), ring buffer
- LastermAgent: single concrete class replacing AgentConnection abstract, constructor(Duplex), factory methods
- LocalAgent + SshAgent untouched — used until Phase 2 replaces SshAgent with SSH tunnel + LastermAgent
- Last-connection-wins: new hub connection displaces previous
- Warm restart (agent died) vs reconnect (hub died) — distinct documented flows
- Agent daemon logs to <stateDir>/agent.log when detached
- EACCES on probe: don't unlink, throw (different user's socket)
- [agent] section in config.toml for buffer caps, socket_path override, log_level
- Tests use real UDS in temp dirs, NOT stdio mocks
- Phase 2 = remote agent daemon via SSH tunnel (LastermAgent.connectTunnel) — separate story

---

## channel-delete-flow — DELETE endpoint + dead channel UI + tab scroll (2026-03-06)

- DELETE /api/channels/:id: sends DESTROY to agent, marks dead in DB, broadcasts CHANNEL_STATE
- SessionManager.destroyChannel(): centralizes PTY kill + scheduler/chunker untrack + channel map cleanup
- UI removeChannel: calls DELETE API, marks dead + nextTick (for watcher to close tab), then filters
- WriteLockIndicator isDead prop: hides Force Take / Request Write on dead AND orphan channels
- Tab bar horizontal scroll: visible thin scrollbar, mouse wheel→horizontal, auto-scroll to active tab on selection

---

## host-dot-dead-tab — Fix host status dot + configurable dead channel tab behavior (2026-03-06)

- New [ui] section in config.toml for UI behavioral config (separate from terminal profile)
- on_channel_dead: 'close' (default) | 'readonly' — configurable tab behavior
- GET /api/config/ui endpoint to expose UI config to frontend
- addClient sends initial SESSION_STATE for all active sessions
- sessionStatusToHostStatus: 'detached' maps to 'live' (green) — agent running = host reachable
- listChannels() excludes dead channels (WHERE status != 'dead') — dead channels are internal bookkeeping

---

## s-backlog-sweep — Fix all S-priority review backlog items (2026-03-05)

- DEFAULT_CHANNEL_NAME constant in shared/constants.ts replaces all hardcoded "Terminal"
- purgeDeadTabs and resolveTabLabel as pure functions in useLayout (DI, no store dependency)
- WS_RECONNECT refactored to dedicated onReconnect/onDisconnect lifecycle events on WsClient
- Auth hook uses URL pathname parsing for exact path matching
- Pairing code retry loop (5 attempts) with SQLite UNIQUE constraint catch
- cols/rows stored in meta.db channels table, passed through SPAWN and warm restart
- SnapshotScheduler max 4 concurrent snapshots with inFlight counter
- _spawnChannelsForHost 10s per-channel SPAWN timeout

---

## m-backlog-sweep — Fix all M-priority review backlog items (2026-03-05)

- GC dead_retention_hours and max_size_per_channel_mb configurable via config.toml [gc] section
- SendQueue extracted to shared class with pending/isDraining/frames getters
- Session reuse already implemented — backlog item was obsolete
- WS input validation in shared/validation.ts (ULID, dimensions, data size, env)
- useRename composable with onCommit callback pattern

---

## editable-channel-names — Editable channel names + backpressure + font fix (2026-03-05)

- channels.title column already exists in DB (nullable) — leverage existing schema
- Default channel name: "Terminal" (simplified from Shell #N counting approach)
- PATCH /api/channels/:id for rename with 1-128 char validation
- Optimistic UI update with rollback on PATCH failure
- Double-click to rename in both sidebar ChannelItem and TabBar
- v-show keep-alive for tabs: prevents terminal replay/destruction on tab switch
- Backpressure across agent→hub pipeline: pause/drain in agent, send queues in LocalAgent/SshAgent
- Font watcher race fix: removed ready.value guard, apply profile unconditionally

---

## [backfill] Channel lifecycle & session persistence (2026-03-04)

**Status:** the first point is superseded by AGENT-DAEMON and REMOTE-DAEMON — a hub restart no
longer marks every channel dead: one a daemon may still hold stays orphan until the hub reaches that
daemon again and adopts it.

- On hub restart: mark all channels dead + sessions closed via startup sweep (markAllChannelsDead)
- ATTACH protocol: TerminalPane sends ATTACH → hub replies ATTACH_OK with snapshot + tail → xterm restore
- Three ATTACH cases: new channel (empty), orphan with live agent (fresh snapshot), orphan with dead agent (cached from spool.db)
- Warm restart: respawn agent with same channel IDs to restore content (optional channelId in SPAWN message)
- CHANNEL_DEAD error code distinguishes "never existed" from "stale after restart"
- CHANNEL_STATE listener moved from App.vue watch to SessionStore.connect() — fixes race condition
- Terminal RESIZE deduplication: track lastSentCols/Rows, debounce 50ms, skip if unchanged
- canWrite ref in useTerminal: default true (single-client), set false until auth confirms ownership

---

## [backfill] Custom fonts & config cascade wiring (2026-03-04)

**Status:** one point superseded: `/api/config/resolved` no longer exists. `GET /api/config/cascade`
replaced it (e65e3fa), and the config store fetches it in `loadProfile()`, after authentication.

- Cross-platform font stack: Consolas → Liberation Mono → Courier New → monospace (no embedding, licensing)
- User fonts: drop .woff2/.woff/.ttf/.otf in ~/.config/lasterm/fonts/, auto-discovered
- Font serving: second @fastify/static at signed /public/fonts/ URLs (decorateReply: false for multi-static)
- Font filename heuristic: family slug from first segment, camelCase→spaces, suffixes→weight (Regular=400, Bold=700)
- GET /api/fonts requires auth because returned font URLs carry the per-boot asset token
- Dynamic @font-face injection: <style> element appended to <head> at startup
- Config load bug: ConfigResolver.loadFromFile() was never called — instantiated but not invoked
- Config store: Pinia useConfigStore.load() fetches /api/fonts + /api/config/resolved in parallel
- Profile propagation: useTerminal(containerRef, wsClient, profile?) — optional param, defaults to DEFAULT_PROFILE

---

## MVP-LASTERM — Implement full lasterm MVP (2026-03-03)

- Plan-provided mode: specs in docs/
- Continuous mode: no pauses between stages

- HostRail: djb2 hash → HSL palette, 48px column
- ChannelSidebar: groups in localStorage, drag not needed for MVP
- PaneLayout: recursive split tree, localStorage persistence
- CommandPalette: module-level singleton, fuzzy includes match
- ConfigResolver: 4-layer deep merge, null removes key, arrays replace
- CLI: manual argv parser (no yargs/commander), dynamic imports for heavy deps
- Onboarding: auto-create local host, openBrowser via execFile
- Token auth: 32-byte hex, timingSafeEqual, chmod 600 auth.json
- Pairing: 6-digit code (padStart), 60s expiry, max 3 active
- Write-lock: 3-tier (auto-claim, request/grant, force), first-attach=writer
- WriteLockManager: standalone class with DI callbacks
- @xterm/headless CJS: default import + destructure
- Auth hook skips /health and /pair/verify

---

## [backfill] Foundational architecture — Stack & design decisions (2026-03-03)

**Status:** superseded in part. SQLite is node:sqlite, not better-sqlite3: see NODE-SQLITE (#893).

- HTTP server: Fastify (perf + TS-first + plugin ecosystem)
- Database: SQLite via better-sqlite3 with WAL mode — meta.db (state) + spool.db (output chunks/snapshots)
- PTY: node-pty for local spawn, agent-only PTY control (hub never touches PTY directly)
- SSH: ssh2 library, agent launched via `lasterm-agent --stdio` over SSH
- WebSocket codec: MessagePack binary serialization (snake_case on wire, camelCase in TS)
- UI: Vue 3 + Vite SPA with Pinia state management
- Terminal: xterm.js (browser rendering) + @xterm/headless (snapshot capture without DOM)
- IDs: ULID everywhere (sortable, monotonic, better DB indexing than UUID)
- Monorepo: pnpm workspaces — packages: agent, hub, web, shared, cli
- Protocol: unified protocol.ts — single source of truth for all message schemas (HELLO, SPAWN, ATTACH, AUTH, SNAPSHOT, LOCK...)
- Entity model: Host (permanent) → Session (runtime) → Channel (PTY instance)
- Session state machine: STARTING → ACTIVE → DISCONNECTED → CLOSED, persisted in meta.db
- Architecture: local-first hub daemon, agents spawned as children (local) or via SSH (remote)
- REST API: all routes under /api/ prefix, WebSocket at /ws (no /api)
- OS-assigned port by default, with an explicit-port override
- Snapshot: event-driven scheduler → chunks in spool.db with cache_index, GC preserves last per channel
- Formatting: biome with tabs
- Tests: vitest, colocated *.spec.ts

---

## SIDE-PANELS — Hiding the host rail and the terminal list (#1560, 2027-01-01)

- Hidden or folded is kept by each browser, one `localStorage` key a fact, not in `[layout]`: a shared value would let a phone fold the desktop's panels, and one key for both facts would let two windows undo each other's.
- What floats is out of the grid's columns: opening it must send no terminal a new size, which would redraw a full-screen program on every look at the list.
- A narrow window floats both panels over a veil, and the panes behind are `inert`; a wide one floats the folded list with no veil, so a press on a pane works at once.
- In a compact window a tapped terminal leaves the keyboard on the button: focusing the terminal would bring up the phone's keyboard over it.
- `panels.toggle` (Ctrl+Shift+B) yields to a config that already gave its chord to another action, where a conflict would set aside the user's whole table. Only this action: the general rule still reports a conflict.

---

## issue-80 — Session recording, export-first (2026-11-22)

- A recording is kept by the hub only until it is saved or discarded: Stop saves the asciicast v3 file through the save dialog, then deletes the hub's copy. A recording ended any other way waits in Recordings, never deleted silently (the user's choice). Where the browser has no save dialog, the download keeps the copy until Discard.
- Recordings live in their own spool tables (STORAGE.md § 4.3), fed where the hub receives OUTPUT, not derived from `chunks`, whose one-second timestamps and GC rules do not fit a recording.
- One total cap (1 GB by default) refuses and ends; a recording also ends at 512 MiB so the player can always reopen it. A recording outlives its terminal's purge.
- Output only, never input; default off; a REC mark while it lasts. A manual start draws the agent's screen first, from a correlated ATTACH.
- The player is the app's own, on xterm.js: no second renderer. It reads v3 and v2.

---

## issue-183 — TLS endpoint identity and startup authority (2026-08-10)

- The hub transport carries endpoint identity: browser, CLI, development proxy, and probes use HTTPS/WSS and validate the peer against the SPKI recorded in `runtime.json`.
- Pin only the SPKI, not a certificate fingerprint. The key is generated once when no operator certificate/key pair is configured, so certificate replacement does not silently become a new identity.
- The browser-token rule is unconditional: browser-originated requests and WebSocket connections carry a token; TLS identity does not replace application authorization.
- Startup uses a sweep of stale browser tokens before serving rather than an instance identifier. The sweep makes prior browser authority invalid before the new listener is observable.
- **Two exceptions since 2026-12-30 (#96), for the remote access alone.** Its listener speaks plain HTTP on `127.0.0.1`: only programs of this computer reach it, and the private network or proxy among them gives the devices HTTPS. And the sweep keeps the pairings of devices trusted when they paired there: without that, any restart of Lasterm locks out a person away from their computer. The cost, another account of the same computer taking the port while the hub does not hold it, is told to the user (`docs/SECURITY.md` § 2.4).
