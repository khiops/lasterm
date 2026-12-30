# lasterm — CLAUDE.md

## Vision

Local-first session terminal platform: hub daemon + remote agents + SSH transport + PWA UI.
Sessions survive client disconnects and device switches; local sessions also survive hub restarts.

## Documentation

**Read these FIRST before any implementation:**

| Doc | What | When to read |
|-----|------|-------------|
| `docs/SPEC.md` | Architecture, components, entity model, data flows, config cascade | Always — primary reference |
| `docs/PROTOCOL.md` | MessagePack framing, all message types, REST API schemas | When touching protocol/API |
| `docs/STORAGE.md` | SQLite schemas, chunking, GC, migrations | When touching DB/storage |
| `docs/SECURITY.md` | Threat model, auth, SSH security, input validation | When touching auth/SSH/validation |
| `docs/ROADMAP.md` | What comes next, in order, with its issues | When choosing or planning work |
| `docs/IDEATION_BRIEF.md` | Original ideation with rationale for all decisions | When questioning "why" |

## Stack

| Key | Value |
|-----|-------|
| Runtime | Node.js 26 LTS, one exact version: `.nvmrc` for CI and `mise.toml` locally (with pnpm, the `packageManager` one), kept equal by `scripts/node-version.spec.ts` (hub, web, desktop shell — the agent is a Rust binary and needs none) |
| Language | TypeScript strict (all packages) |
| Monorepo | pnpm workspaces |
| Package manager | pnpm |
| Linter/formatter | biome |
| Test framework | vitest; the `*.browser.spec.ts` web specs in browser mode, through Playwright, on the machine's Edge (Windows) or Chrome |
| Test pattern | `*.spec.ts` (colocated) |
| PTY | `async-xpty` — Rust, inside the agent. No Node PTY anywhere |
| SSH (client + mock server) | ssh2 (Client + Server) |
| Terminal (UI) | xterm.js + addon-fit + addon-search + addon-unicode11 |
| Terminal (Agent) | the `vt100` crate — Rust screen model in `headless.rs` |
| Codec | @msgpack/msgpack |
| Storage | `node:sqlite`, built into Node (WAL mode), through `packages/hub/src/storage/sqlite.ts`; `storage/spool-checkpointer.ts`'s worker is the only exception |
| HTTP/WS | Fastify + @fastify/websocket |
| UI framework | Vue 3 (Composition API) |
| UI build | Vite |
| UI state | Pinia |
| Config parse | @iarna/toml |
| IDs | ulid |

## Monorepo Structure

```
lasterm (root)        → workspace root + CLI entrypoint. NOT published.
packages/
├── shared/           → @lasterm/shared (private, never published)
├── hub/              → @lasterm/hub    (private, never published)
└── clients/
    ├── web/          → @lasterm/web (not published, embedded by hub)
    └── desktop/      → @lasterm/desktop (Tauri)
crates/
├── lasterm-agent/        → the agent. A Rust binary, not an npm package.
├── lasterm-hub-lock/     → napi-rs addon holding the single-hub lock, and opening the local agent's socket or pipe after checking its peer's account
├── lasterm-tls-identity/ → napi-rs addon generating and keeping the hub's TLS key and certificate
├── lasterm-process-lock/ → the kernel lock under the hub lock
└── lasterm-protected-fs/ → descriptor-relative access to protected files
```

**No working Lasterm reaches users through npm, and nothing here publishes.** No
workflow runs `npm publish`, and every package is marked private so a recursive
publish cannot release one by accident.

**`@lasterm` is unclaimed on npm.** What exists there is three `@termora/*` names
holding 0.0.1 placeholders, published before the rename, which now reserve a scope this
product does not use. The unscoped `lasterm` is not on npm either: `npm view lasterm`
answered E404 on 2026-10-01. Since
nothing here publishes, the only thing the scope buys is that nobody else takes it —
worth an hour, and it is not done. Verified against the registry on 2026-08-07 rather
than inferred: `npm view @termora/hub version` answers 0.0.1, `@lasterm/hub` answers
that it does not exist.

The hub ships as a single executable that embeds its own Node, so an npm install
would reintroduce the runtime requirement that executable exists to remove. The only
desktop package distributed is **the one the Microsoft Store signs**: the release
workflow publishes the agents and the Windows hub, no desktop installer, and keeps the
unsigned MSIX as a run artifact for the Store (STORE-ONLY-DESKTOP in
`docs/decisions.md`). The Store lists it (`winget install 9P82QRJ6VDWL --source msstore`
installs the same package, README.md), and the release workflow's `store` job, once
`STORE_PRODUCT_ID` is set, submits a release that adds a Store news fragment and leaves one
without as a Partner Center draft (`packages/clients/desktop/msix/README.md`,
`packaging/store/news/README.md`); attaching the package the Store signs to
the release and publishing it to winget's default source are planned (#619, #620). The
desktop has no updater of its own: the Store updates it. The Store install reads the public
Store version manifest for notices and opens the Store after the user confirms an update
(STORE-UPDATE-NOTICE).

Dependencies: shared ← hub, shared ← web.
The hub spawns the agent binary for local sessions and deploys it over SSH for remote
ones, fetching it from GitHub Releases version-matched to itself (SPEC.md §3.5).
hub embeds web build output as static files.
No Node process opens a PTY: the agent does it in Rust, through `async-xpty`.

## Commands

```bash
pnpm install              # Install all deps
pnpm dev                  # Start hub + UI dev servers (concurrent)
pnpm build                # Build all packages
pnpm test                 # Run all tests (vitest)
pnpm lint                 # Lint + format check (biome)
pnpm lint:fix             # Auto-fix lint issues
pnpm icons                # Render every icon file from packaging/brand (see its README)
pnpm -F @lasterm/hub test # Test single package
pnpm -F @lasterm/web dev  # Dev single package
scripts/dev/check.sh      # Everything CI checks on a PR, before pushing (below)
```

### Local safety net

`scripts/dev/check.sh [--desktop] [--dry-run] [label]` (bash; Git Bash on Windows) runs, in the
checkout it is called from: biome, the shared build, `pnpm typecheck`,
`pnpm build:test-tls-material --locked`, `pnpm test:run` and `cargo test --workspace` against a
throwaway profile, `cargo fmt`, clippy (on Windows with `--target x86_64-pc-windows-msvc`) and the
desktop crate's `cargo fmt`; `--desktop` adds that crate's clippy and tests. Every step runs, prints
`<step>: exit=<code>` and keeps its log in `$TMPDIR/lasterm-check/<label>`; a summary with the test
counts ends it. Every worktree builds into the main checkout's `target` directories, never a fresh
one (see below), unless `LASTERM_CARGO_TARGET_DIR` or `CARGO_TARGET_DIR` names another. Its cargo
test and clippy steps, the desktop crate's included, first run `cargo clean --workspace` there:
cargo would otherwise take the workspace's crates, or the desktop's build script, as another
checkout last built them, and test or lint that checkout (#862). That rebuilds them on every run,
about 25 s for the main workspace on Windows, and in other checkouts at their next build; the
dependencies stay built. It holds while nothing else, an editor included, builds into those targets
during the run. Its steps mirror the `lint`, `test` and `build-agent` jobs of
`.github/workflows/build.yml` and the Windows lint jobs of `ci.yml`: change them together.

### TypeScript test prerequisite

The hub TypeScript specs load the `lasterm-hub-lock` and `lasterm-tls-identity`
Rust addons, and run the `lasterm-tls-test-material` generator and the `lasterm-agent`
binary, from the cargo target directory; the shared addon-loader spec loads `lasterm-tls-identity` as its real addon. Build them before a root test run, and again after editing a crate, with
the same `CARGO_TARGET_DIR` as the tests (`pnpm -F @lasterm/hub test` builds them
itself):

```bash
pnpm build:test-tls-material
pnpm test
```

That is the only build the hub test setup accepts; a plain `cargo build` is refused.
Worktrees that share one `CARGO_TARGET_DIR` also share cargo's record of which
crates are fresh, and it goes by modification time: after another worktree has
built, a `cargo build` here can compile nothing and only relabel that worktree's
artifacts as this checkout's (#544). So the script cleans the crates it builds first
unless the build it recorded last is intact and matches this checkout, and records
which checkout built, with a digest of the manifests, `Cargo.lock`,
`rust-toolchain.toml` and `.cargo/config.toml` it built with. It records nothing when another build wrote
into these crates while it ran. The setup compares each artifact with the sources
of the checkout the record names, and refuses a build that predates them, differs
from this checkout's (#129), was made with other manifests, or that the record
does not cover.

### Production build & run (local, Linux native)

macOS is not a supported target: nothing builds or tests it (#224). On Windows, use
`scripts/build-hub.ps1` and `scripts/build-desktop.ps1`.

```bash
./scripts/build-agent.sh   # Rust agent → dist/sea/lasterm-agent (cargo --release)
./scripts/build-hub.sh     # Hub SEA (builds+embeds web) → dist/sea/lasterm-hub
                           #   + its addons beside it: lasterm_hub_lock.node, lasterm_tls_identity.node
cd dist/sea && ./lasterm-hub start --port 4100   # serve PWA at https://127.0.0.1:4100 (--daemon/--open)
./lasterm-hub pair         # 8-digit code to authorise a browser client; also: status | stop
```

- Hub SEA resolves the agent **co-located** in the same dir (`dist/sea/`) via `sea-agent-resolver.ts`; the agent spawns lazily on first local session.
- Its native addons are **installed beside it** too, never extracted (#889): it loads `lasterm_hub_lock.node` and `lasterm_tls_identity.node` from its own directory and refuses to start unless each holds the bytes recorded in the `addons.json` it embeds (SECURITY.md § 4.5). Move or copy the executable with them. The desktop bundles them as Tauri resources, and the release publishes the Windows hub as a zip of the three. Nothing is extracted at all: SQLite is `node:sqlite`, inside the embedded Node (#893).
- Native SEA embeds the host Node — build cross-platform binaries on their target OS (Windows hub on Windows). Rust agent verify must include `cargo clippy --target x86_64-pc-windows-msvc --all-targets -- -D warnings` (cfg(windows) lints invisible to Linux clippy).
- Windows Rust builds link the C runtime statically (`.cargo/config.toml`, #924): a Windows without the Visual C++ Redistributable has no `VCRUNTIME140.dll`. A `RUSTFLAGS` in the environment replaces that flag. `build.yml` runs `node scripts/pe-imports.ts` on each Windows binary it builds and fails on such an import.
- Config: `~/.config/lasterm` · State: `~/.local/state/lasterm`. A build not made by the release workflow uses `lasterm-dev` instead, and reads the release's `config.toml` under its own (SPEC.md § 7, Build channels).

### Desktop UI tests (Windows)

```powershell
.\scripts\dev\desktop-ui.ps1 [-Build]        # run the built app with a CDP port (9333)
node scripts/dev/ui/cdp.mjs eval "<js>"      # also: type [--no-enter] "<text>", shot <file.png>, watch <s> "<js>"
node scripts/dev/ui/cdp.mjs eval-file <f.js> # also: type-file [--no-enter] <file>
node scripts/dev/ui/cdp.mjs api GET api/health   # the app's hub REST API; JSON on stdout
node scripts/dev/ui/cdp.mjs drop <x> <y> <path> [<path>…]   # drop files or folders, no mouse
node scripts/dev/ui/cdp.mjs dragover [--hold <s>] [--eval-file <f.js>] <x> <y> <path> [<path>…]
powershell -NoProfile -STA -File scripts\dev\ui\drag-file.ps1 -File <path> -X <cssX> -Y <cssY>
.\scripts\dev\desktop-ui.ps1 -Stop
```

- `-Build` always compiles into `target\desktop-ui\build` and keeps it, so a rebuild recompiles only
  what changed. Never build in a fresh target directory, and never outside the repository: every
  crate's build script is a new executable, and the maintainer's antivirus flags each one outside
  their development folder.
- The app runs from a copy in `target\desktop-ui\bin`, against the real profile. An agent started
  from a `target\release` locks its executable, and the next build then fails with "access denied".
- **Drop files with `cdp.mjs drop`**, which moves no mouse: it drags paths onto the page at a CSS
  point (`getBoundingClientRect()`) through `Input.dispatchDragEvent`, as a copy, and prints
  `dropped …`, or `refused: …` when the page did not cancel its dragover; the drag then leaves the
  page, with no drop. The page gets what a real drop gives it, which the app's upload code relies on
  (`packages/clients/web/src/utils/upload-walk.ts`): `dataTransfer.files` (a folder as a File of
  size 0), `webkitGetAsEntry()` for files and folders, and `getAsFileSystemHandle()` resolving to
  readable file and directory handles. Those handles keep in IndexedDB and, after a reload, come
  back with `queryPermission` at `"prompt"`, like a real drop's: such a drop is resumable.
- **Except under `%LOCALAPPDATA%`, which holds `%TEMP%`.** Chromium treats it as sensitive: a
  dropped file's handle cannot read (SecurityError) and a folder's never resolves, so the app goes
  on with the entry after its bound, and that drop cannot be resumed after a restart. Keep test
  files under the repository instead (`target\` is ignored by git).
- `dragover` holds the drag over the point (`--hold`, default 1 s), prints the `--eval-file`
  script's value while it is there, then drags it out of the page: a dragleave, no drop. `eval` or
  `shot` from another shell see the overlay during the hold. Ctrl+C ends the hold early; a
  `dragover` killed outright leaves the page in the drag, overlay up, until the next drag. CDP's
  `dragCancel` alone fires no event at all, hence the drag out.
- A CDP drag enters the page directly, past the window's native drop handling. `drag-file.ps1`
  performs a real OLE drag from another window instead. Use it only for that native path (a drop
  from another app, the window's own drop handling), and for a drop the page refuses: a real one
  ended, when measured (Windows 11, WebView2 159), with a dragleave at (0, 0), the same as a drag
  carried out of the window or cancelled with Escape, then within 24 ms a mouse move over the page,
  which the app answers with its refusal note when it comes within 100 ms (#1468); a CDP one leaves
  the page, with no such move. It moves the user's mouse for a few seconds, then puts it back. Run it
  with `-SelfTest` first, before trusting a result it gives on the app; the self-test also prints
  which mouse events it saw as injected and which as physical.
- `drag-file.ps1` starts only once the mouse has rested for 2 s, and cancels the drag, with no drop,
  at any physical mouse event or a cursor found off its path. Exit 3 (interfered, or busy: no rest
  within 30 s) and 4 (timed out, `-TimeoutSeconds`, default 20) mean the result is discarded: retry
  later. 0 is a drag that ran, its `drop effect: …` the target's answer; 1 a harness failure.
- Text with quotes, `|` or line breaks goes in a file, for `eval-file` or `type-file`. A `node`
  reached through a `.cmd` shim (Volta's did, and mise's shims can) hands its arguments to cmd.exe,
  which cuts one at a newline, drops `^`, expands `%NAME%`, and splits the command at a `|` or `&`
  outside what it takes for quotes. With `mise activate` in the shell, `node` is the real
  executable, but the file forms work whatever starts it. `eval-file`
  yields the script's last value and keeps its `let`/`const` to itself. `type` presses Enter at the
  end unless `--no-enter`, and each line break of the text is an Enter too.
- `api <METHOD> <path> [body.json]` finds the hub's port in `runtime.json` in the state directory,
  sends the token the page keeps in `localStorage` (`lasterm_token`), and connects to 127.0.0.1 only,
  pinning the TLS key `runtime.json` records. POST, PUT and PATCH send `{}` without a body file. It
  acts on the real profile: read before writing. From Git Bash, drop the path's leading `/`, which
  it would rewrite into a Windows path.

## Conventions

### Code

- All protocol messages use **snake_case** on the wire (MessagePack)
- All TypeScript interfaces use **camelCase**
- Codec layer handles conversion at encode/decode boundaries
- IDs: ULID everywhere (sortable, no UUID)
- Timestamps: ISO 8601 strings in DB and protocol
- SQL: parameterized queries ONLY (never interpolate)
- Errors: structured `{ code, message }` — never throw raw strings
- File permissions: chmod 600 for auth.json, DB files

### Dependencies

- External deps via `catalog:` in pnpm-workspace.yaml
- Internal deps via `workspace:*`
- An ordinary update waits until the release is 14 days old. **A security fix never waits**: take
  the smallest compatible patched version as soon as it is published, whatever its age and that of
  the transitive packages it needs. If pnpm refuses one as too recent, list its exact version in
  `minimumReleaseAgeExclude`.

### Logging

A terminal sees everything its user types, so its logs must never turn into a keylogger.

- **INFO is what ships.** The shipped hub and agent log at INFO, and those logs are kept: the desktop writes the hub's output to `hub.log`, and there are also `hub.jsonl` and `agent-daemon.jsonl`. A line at INFO or above is for rare events only: lifecycle, errors, security events.
- **Hot paths log at DEBUG, or not at all.** Nothing that runs per WebSocket frame, keystroke, output chunk or routine request may log at INFO or above. A line per keystroke records when and how fast someone types, even without the bytes.
- **Never log user content, at any level.** That means input bytes, terminal output, clipboard, and secrets (tokens, pairing codes, passwords, passphrases, the asset token inside a URL). Name the type, size or id instead, but never a secret's size: a length narrows a brute-force search. Say whether one was given, cached or cancelled; the passphrase spec in `packages/hub/src/security-events.spec.ts` checks it (#644).
- **Detailed logging** (#1339, STORAGE.md § 12.2 and § 12.3) has lines of its own, never a usual line with fields taken out: `detail!` in `crates/lasterm-agent/src/detail.rs`, and in the hub `packages/hub/src/logging/detail-recorder.ts`, whose fields are numbers, words of the code, or texts through a reducing function (`detail-values.ts`). A new message type between hub and agent gets its row in both: `message_type` there, `TYPES` here. A hub line about a remote host carries its `hostId`.
- **Security events** go through `SecurityLog`, and they carry no secret either.
- **Adding a hot path:** extend the keystroke spec in `packages/hub/src/security-events.spec.ts`, which fails if a burst of INPUT frames leaves anything at INFO or above, or the routine-request spec beside it, which does the same for REST requests.

### Testing

- Unit: vitest, colocated `*.spec.ts`
- Integration: SQLite in memory (`:memory:`, `openTestDatabases`), through `storage/sqlite.ts`
- E2E (remote): mock SSH server (never real SSH in CI)
- PTY: exercised by the agent's Rust tests (`cargo test`), Linux and Windows
- WS: mock for UI tests, real for E2E
- A new validation rule gets a unit test on its table or validator, beside it, so a broken rule fails under its own name rather than a route's (#459).
- The route keeps **one** test proving it consults that table: a refused value gets its 4xx and error shape, an accepted one is stored.

### Git

- Commit format: `type(scope): description`
- Types: feat, fix, refactor, docs, test, chore
- Scopes: shared, agent, hub, web, desktop, root
- Branch: `main` for trunk, `feat/xxx` for features

## Architecture Quick Reference

```
UI (Vue 3 + xterm.js) ──── WSS + HTTPS ──── Hub (Fastify, 127.0.0.1:<assigned port>)
                                            ├── Local agent daemon (UDS / named pipe)
                                            ├── Remote agent (ssh2: stdio, or a daemon's socket)
                                            ├── meta.db (config, relational)
                                            └── spool.db (output, snapshots)

Agent (local or remote, same binary):
  stdio or socket → MessagePack frames → PTY manager (async-xpty, Rust) → N channels
                  ← MessagePack frames ← OUTPUT/SNAPSHOT
  Hub never touches PTY directly — agent is the universal PTY manager.
```

### Three tiers, and what "local" means

| Tier | Relationship |
|------|--------------|
| GUI client | Bundles a hub and launches it, **and** can pair to a hub on another machine with a pairing code (`lasterm pair`). |
| Hub | The client drives one hub, its own or a paired one. It asks *that hub* to reach a host the hub can see. |
| Agent | Deployed **by the hub** onto the target, matched to its OS and architecture. |

**"Local" is relative to the hub, never to the client.** The hub a client drives
may not be the hub it launched. A gesture that ends things — quit, stop — acts on
the hub the client *owns*, i.e. launched; never on one it merely connected to,
whose terminals belong to other people (#142). The hub enforces it: `/api/quit`
and `/api/shutdown` require a loopback connection, not one of the remote access, **and** the owner
token from `runtime.json`, which only a process of the hub's own OS user on its machine can
read. A paired client, browser or remote, cannot end the hub. The desktop's hub
also ends with the desktop (`--exit-with-stdin`, #188). When a client can drive a
hub it did not launch (#193), its close gesture for that hub is **Disconnect**;
Quit stays for the hub it owns.

The hub binds `127.0.0.1`, on two listeners at most: this computer's own, and the
remote access's (`[access]`, off by default, #96), which takes what a private
network or a proxy of this computer sends it. Judge what a request may do by the
listener that accepted its socket (`isRemoteRequest`), never by its address: a proxy
makes every request look local. A listener the network reaches directly is still to
come (#96).

### Why quitting kills process trees when an API exists

Scope: the **local** hub and the **local** agent — the binaries a new
installation replaces. Remote agents are peers the hub deployed elsewhere; no
local install touches them, and no gesture stops them.

The API chain reaches only what cooperates: hub → agent → shell, and it stops
there — `DestroyAllSummary::confirmed_shell_exits` says as much in code. The
shell's descendants (a dev server, a compose stack, anything detached) get
nothing, and on Windows they hold the handles on the files an update replaces.
`kill_tree()` and the Job Object are therefore load-bearing: without them a cold
start cannot replace the binaries.

On Unix the promise is only the shell's **process group**, so a `setsid` escapee
survives (#113); Windows is strictly stronger, and that asymmetry is chosen. The
identity-validated stop is what turns "asked it to go" into "confirmed it went".

The local agent can serve more than one local hub (#127): any hub of the same OS
user that reads the same `auth.json`, in practice a development hub beside the
desktop's. Quit completely stops that agent all the same, so the other hub's local
terminals end too. This is accepted for that case (#142); a hub-by-hub quit would
need the agent to outlive a quit that also has to free its binaries for an update.

## Entity Model

Host (permanent) → Session (runtime) → Channel (PTY instance)
ChannelGroup (organizational, per host)

## Config Cascade (4 layers, deep merge, last wins)

1. Built-in defaults (code)
2. `config.toml` (XDG config dir on Linux, %APPDATA% on Windows — see SPEC.md § 7)
3. `hosts.profile_json` (per-host, meta.db)
3.5. Agent visual hints (from HELLO, ephemeral — no agent sends any today, so this layer is empty)
4. `channels.profile_json` (per-channel, meta.db)

**Port:** the `--port` flag, else `LASTERM_PORT`, gives an explicit port; otherwise the OS assigns
a free one, and the hub writes the port it took to `runtime.json` in the state dir (SPEC.md § 3).
Both entry points resolve it through `resolveStartPort` (`packages/hub/src/start-port.ts`). An
explicit port that is taken, or that the system refuses as reserved (EACCES: Windows' excluded
ranges, #573), moves up to 99 ports higher (`zero_conf`, `listenFromPort` beside it). A privileged
port refused on POSIX does not move: the start fails and says why.

## Common Pitfalls

- never store SSH passwords (prompt at connect, clear after auth)
- spool.db writes are continuous/heavy — use INCREMENTAL auto_vacuum, not full VACUUM
- SQLite goes through `storage/sqlite.ts`; the only exception is `storage/spool-checkpointer.ts`'s worker source, which only opens, sets synchronous NORMAL, checkpoints and closes. `node:sqlite` binds NULL for a parameter left out, without a word, and is still a release candidate that changes between Node minors. Before a Node bump, run `storage/sqlite.spec.ts` first and update the worker source too (STORAGE.md § 2)
- MessagePack Uint8Array: use `@msgpack/msgpack` with `useBigInt64: false`
- SQLite cross-DB: no FK between meta.db and spool.db — use cache_index for consistency
- Auth token comparison: always `crypto.timingSafeEqual` (constant-time)
- astix auto-indexes via file watcher — NEVER call `reindex_project` explicitly unless you get a stale index error after a `get_symbol`/`get_symbols` failure. Write → get_symbols works without reindex.

### Microsoft Store news

A change users will see adds its own named `packaging/store/news/<change>.md`
file in its own pull request, with one `<language>: …` line for **every display
language of the app** (`packages/shared/src/display-languages.json`; today `en`,
`fr`, `es`, `de`, `pt`, `zh` and `ja`), never English and French alone. Write it for
someone who does not program: what changes for them, in the interface's own words, with
no library, protocol or internal case named. A dependency update or a rare fix gets no
line: the GitHub changelog has it. Before merging a release pull request, check that a
fragment was added since the previous tag: without one, the Store package stays an
unsubmitted draft. A new display language also needs its Store listing, published once in
Partner Center before the next release, and its What's new frame. If a tag has already left an uploaded Store
draft, follow the recovery procedure. `packaging/store/news/README.md` covers both.
