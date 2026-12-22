# Development

Use this guide to build, test and package Lasterm. See the [README](README.md) for what the app does and how to get it.

## Prerequisites

- Node.js, using the exact version in [`.nvmrc`](.nvmrc) and [`mise.toml`](mise.toml).
- pnpm, using the `packageManager` version in [`package.json`](package.json).
- Rust, using the toolchain pinned in [`rust-toolchain.toml`](rust-toolchain.toml).
- Git and Bash. On Windows, use Git for Windows to run `scripts/dev/check.sh` and its spec.
- PowerShell 7 (`pwsh`) on Windows for the build and packaging scripts and their specs.
- Microsoft Edge on Windows or Google Chrome elsewhere for `*.browser.spec.ts`. Playwright drives the installed browser.

## Setup

```sh
# Install all dependencies
pnpm install

# Start hub + UI dev servers concurrently
pnpm dev
```

The hub starts on HTTPS at an OS-assigned port and the Vite dev server on
`http://localhost:5173`. Vite resolves the published `runtime.json` for each
proxied request, so it can follow the port chosen after Vite itself starts.

## Commands

```sh
pnpm build            # Build all packages
pnpm build:test-tls-material   # Native addons the hub specs load; before `pnpm test`, and after editing a crate
pnpm test             # Run all tests (vitest)
pnpm typecheck        # Type-check every package
pnpm lint             # Lint + format check (biome)
pnpm lint:fix         # Auto-fix lint issues
cargo test --workspace   # The agent and the other Rust crates
scripts/dev/check.sh     # Everything CI checks on a pull request, one log per step (bash)

# Single-package operations
pnpm -F @lasterm/hub test   # builds the native addons itself
pnpm -F @lasterm/web dev
```

To serialize cooperating checks, set `LASTERM_CHECK_TARGET_LOCK_ROOT` to a
dedicated directory under the current user's local temporary directory. Set
`LASTERM_CARGO_TARGET_DIR` to one of its existing child directories, and with
`--desktop` also set `LASTERM_DESKTOP_CARGO_TARGET_DIR` to an existing child.
Keep the directories and mounts stable throughout each check. Use native
Python on Windows (NTFS, same Windows session) or Linux (ext4, XFS or Btrfs on
the original filesystem mount). If the system temporary directory is a bind
mount, set `TMPDIR` to a directory on its original mount for the check.
Other build commands need their own isolated targets. A conflicting check
waits up to 30 seconds before returning 75. Interrupting a running check
stops its children before the target becomes available. After Ctrl+Break,
Git Bash may report Windows' console interruption status instead of 130.
`--dry-run` only prints the target resolution.

## Headless local-spawn testing

Use the headless harness to exercise the hub WebSocket `AUTH` + `SPAWN` path without opening
the browser or touching your real Lasterm state:

```sh
scripts/dev/headless-hub-test.sh start   # isolated hub on :4199 with debug logging enabled
scripts/dev/headless-hub-test.sh spawn   # run AUTH + SPAWN probe
scripts/dev/headless-hub-test.sh logs    # hub connection-lifecycle log tail
scripts/dev/headless-hub-test.sh alog    # local agent daemon log tail
scripts/dev/headless-hub-test.sh stop
scripts/dev/headless-hub-test.sh reset
```

The harness writes all config, runtime, and state under `.tt/headless-hub/`. Override the
location or port with `TT_DIR=/tmp/lasterm-headless` or `TT_PORT=4201`. The hub's dev
agent resolver uses `target/release/lasterm-agent`, so rebuild that binary after Rust changes
before relying on the agent daemon log tail.

### Microsoft Store PowerShell fails to start on Windows

Windows runs every PowerShell 7 of the Store package in one container, created with the first one.
A program that starts that first one directly inside its own job object keeps the container for
itself, and every other PowerShell 7 of the Windows session is then refused with
`Access is denied (os error 5)`. Lasterm's terminals leave the container free, but an agent started
by an older build, Lasterm Dev included, can still hold it.

- To confirm, run `pwsh --version` from Command Prompt: it fails too. In Event Viewer, under
  **Applications and Services Logs → Microsoft → Windows → AppModel-Runtime → Admin**, events 212
  and 208 name `Microsoft.PowerShell` with error `0x80070005`.
- The agent daemon log records `ConPTY process launch failed` with the failing call and its error
  code.
- To recover, save your work and end the PowerShell 7 terminals of the older build with `exit`.
  Closing a window may leave its terminals running in the local agent. Until then, use the
  **Windows PowerShell** profile (`powershell.exe`, version 5.1) for local work. The build and
  packaging scripts still require PowerShell 7.

## Production build (single executable)

Build the Linux hub with the commands below. On Windows, run `scripts\build-agent.ps1` and
`scripts\build-hub.ps1` in the same order.

```sh
./scripts/build-agent.sh   # Rust agent → dist/sea/lasterm-agent  (cargo --release)
./scripts/build-hub.sh     # Hub SEA    → dist/sea/lasterm-hub
                           #   builds the web UI, embeds it, bundles the hub, produces a Node
                           #   Single Executable Application, and puts its two addons beside it
```

Both binaries land co-located in `dist/sea/`; the hub resolves the agent next to its own executable,
and loads its two native addons (`lasterm_hub_lock.node`, `lasterm_tls_identity.node`) from there too.
Run it:

```sh
cd dist/sea
./lasterm-hub start --port 4100   # serves the PWA at https://127.0.0.1:4100  (add --daemon / --open)
./lasterm-hub pair                # prints an 8-digit code to authorise a new browser client
./lasterm-hub status
./lasterm-hub stop                # the hub alone: the local agent keeps its terminals for the next one
./lasterm-hub quit                # the local agent first, ending its terminals, then the hub
```

The hub's owner can stop it with `stop` or `quit`. Both commands read the owner token from
`runtime.json`, which is readable by the hub's OS user. See the [configuration reference](docs/CONFIG_REFERENCE.md#location)
for configuration and state paths.

Without `--port`, the hub uses `LASTERM_PORT` when set or lets the OS assign a port.
Open the HTTPS address it prints at startup. See the [web client notes](docs/SPEC.md#34-web-client-lastermweb)
for the browser and certificate setup required to install the web app.

> A native SEA embeds the host Node runtime. Build it on the target OS.

## Release MSIX identity

The release workflow packages the unsigned MSIX for the Microsoft Store only when the repository has the
Partner Center package identity configured as GitHub repository variables. The unsigned package stays a
workflow-run artifact (`msix-x86_64-pc-windows-msvc`, kept 30 days) and is never uploaded to the release. Set
these once under
`Settings` -> `Secrets and variables` -> `Actions` -> `Variables`:

| Variable | Value |
|----------|-------|
| `MSIX_IDENTITY_NAME` | Partner Center package/identity name |
| `MSIX_PUBLISHER` | Partner Center publisher subject, for example `CN=...` |
| `MSIX_PUBLISHER_DISPLAY_NAME` | Publisher display name shown for the app |

If any of these variables are unset, a release packages no MSIX. Pushes and pull requests do not build the
desktop app. A manual `ci.yml` dispatch packages the MSIX on Windows, with placeholder identity values when
the variables are unset, and keeps it as an artifact only when they are set.

## Architecture

```
UI (Vue 3 + xterm.js) ──── WSS + HTTPS ──── Hub (Fastify, 127.0.0.1:<assigned port>)
                                            ├── Local agent daemon (Unix socket / named pipe)
                                            ├── Remote agent (ssh2: stdio, or a daemon's socket)
                                            ├── meta.db  (hosts, sessions, channels, tokens)
                                            └── spool.db (output chunks, snapshots)

Agent (local or remote, same binary):
	stdio or socket → MessagePack frames → PTY manager (async-xpty, Rust) → N channels
	                ← MessagePack frames ← OUTPUT / SNAPSHOT

Hub never touches PTY directly — the agent is the universal PTY manager.
```

The local agent is a detached daemon listening on a Unix socket, or a named pipe on
Windows. The hub starts it for the first local terminal and connects to it again after a
restart, which is why local terminals outlive the hub. One daemon can serve several hubs
of the same OS user, each seeing only the terminals it started (#127).

The hub daemon binds to `127.0.0.1` on an OS-assigned port by default and serves
both the HTTPS REST API (`/api/*`) and WSS endpoint (`/ws`). An explicit port is
an override. The certificate is configured by the operator, or generated by the
hub itself — in which case the key and the leaf certificate over it are created
once and kept, and a new leaf is signed over the same key only when the stored one
can no longer serve, as when it nears expiry. The public key's fingerprint is
recorded with the endpoint identity in `runtime.json`, and that is what a client
pins.

### Agent distribution

The hub bundles the agent binary for **its own** OS/arch (used for local sessions, available offline at
install). Agents for **remote** SSH hosts of other OS/arch are **not** bundled — the hub downloads the
matching, version-matched, checksum-verified binary from GitHub Releases on demand and uploads it to the host
over SFTP, so the remote host never needs outbound internet. Pre-populate with `lasterm-hub agent fetch
<os-arch> | --all`.

> **Air-gapped note:** this assumes the **hub** has outbound internet. If the hub itself is air-gapped, a
> fetch fails with an actionable message (download URL + cache path + filename); download the binary and its
> `SHA256SUMS` on a connected machine, transfer them, and drop them in the binary cache. See
> [`docs/SPEC.md` §3.5](docs/SPEC.md) for the full distribution model.

### Remote hosts

By default a remote agent runs on SSH stdio: it ends with the connection, and its
terminals' shells with it; when the hub reconnects, it starts a new shell in each. A host
added through the Add Host dialog keeps an agent running unless its creator picks No or
"Follow the global setting"; the batch import stores its one Yes/No checkbox for every
imported host; Duplicate copies the source host's answer; older
hosts and API-created hosts without the field follow `[ssh] remote_daemon`, which is off
by default. A host that keeps an agent running starts it detached instead, on a Unix
socket in its state directory, and the hub reaches that socket through the SSH connection
(`direct-streamlocal`), or through a relay the agent runs over an exec channel where the SSH
server refuses that (#755). Its terminals then survive a dropped connection and a hub restart.
The daemon exits by itself after 30 minutes with no terminal and no hub connected.

On a Linux host with systemd and lingering on (`loginctl enable-linger <user>`), the daemon
runs in a systemd scope of its own, outside the login sessions. Without lingering it stays in
the SSH session that started it, which a host with `KillUserProcesses=yes` ends at logout.
A Windows remote's agent listens on a named pipe, which no SSH channel carries: the hub always
reaches it through the relay, and starts it with `--daemon --detach`, which leaves the SSH
session's job. Where that job forbids it, the host runs its agent on stdio and says why. See
[`docs/SPEC.md` §3.2](docs/SPEC.md).

The hub sends an SSH keepalive every 15 s, so a host that goes silent without closing the
connection is dropped within a minute. The hub then reconnects it, retrying for up to five
minutes, through its jump host when it has one, and a terminal restart asked for meanwhile
waits for the host rather than fail.

A remote host's menu (right-click its badge in the rail) connects it without opening a
terminal, reconnects it, or disconnects it. A host that keeps an agent running keeps its
terminals through both: they run on, and the next connection takes them up. On stdio they end
with the connection, so Reconnect and Disconnect first say how many and ask. After a Disconnect
the hub leaves the host alone, even when a window reopens its terminals, until you connect it,
reconnect it, or open or restart a terminal there. A hub restart forgets that, and reaches the
host as usual. See [`docs/SPEC.md` §5.5b](docs/SPEC.md).

## Packages

| Package | Workspace name (not published) | Description |
|---------|----------|-------------|
| `packages/shared` | `@lasterm/shared` | Protocol types, MessagePack codec, entity types, config types |
| `crates/lasterm-agent` | a Rust binary | PTY manager — async-xpty + the vt100 crate + MessagePack framing |
| `packages/hub` | `@lasterm/hub` | Fastify daemon — session manager, client manager, storage, SSH transport |
| `packages/clients/web` | `@lasterm/web` | Vue 3 PWA — embedded in hub at build time, not published separately |
| `packages/clients/desktop` | `@lasterm/desktop` | Tauri desktop app that launches its own hub as a sidecar |
| `crates/lasterm-hub-lock` | a napi-rs addon | The hub's single-instance lock, loaded by the hub |
| `crates/lasterm-tls-identity` | a napi-rs addon | Generates and keeps the hub's TLS key and certificate |
| `crates/lasterm-process-lock`, `crates/lasterm-protected-fs` | Rust libraries | The kernel lock under the hub lock; descriptor-relative access to protected files |
| root | workspace root | CLI entrypoint — thin wrapper around `@lasterm/hub`. Not published |

Contributions use the [Developer Certificate of Origin](https://developercertificate.org/). Sign off commits with `git commit -s`.
