# lasterm — Security Specification

> Version: 0.1.0 (MVP)
> Status: draft
> Last updated: 2026-12-30

## 1. Threat Model

### 1.1 Architecture Security Context

```
┌──────────────────────────────────────────────────────────┐
│ User's machine (trusted)                                  │
│                                                           │
│  Browser (PWA) ──── WSS/HTTPS ──── Hub daemon             │
│  127.0.0.1:<port>   │            127.0.0.1:<assigned port>│
│                      │            ┌───────────────┐       │
│  Token auth          │            │ meta.db       │       │
│  (Bearer header)     │            │ spool.db      │ 0600  │
│                      │            │ auth.json     │       │
│                      │            │ config.toml   │       │
│                      │            └───────────────┘       │
│                      │                                     │
│                      │ UDS / named pipe (local daemon)     │
│                      │ agent.sock 0600, parent dir 0700    │
│                      │ AUTH token + filesystem perms       │
└──────────────────────┼────────────────────────────────────┘
                       │ SSH (encrypted)
                       │ No port opened on remote
┌──────────────────────▼────────────────────────────────────┐
│ Remote machine                                             │
│                                                            │
│  lasterm-agent ──── stdin/stdout ──── SSH server            │
│  (no network listener)               (port 22, standard)  │
│  or, where the host keeps a daemon: its own UDS, reached   │
│  through the SSH connection (direct-streamlocal)           │
│                                                            │
│  PTY processes run as the SSH user                         │
└────────────────────────────────────────────────────────────┘
```

With the remote access on (§ 2.4), a second listener takes what a private network or a proxy of the
user's machine sends it:

```
Other device ──── HTTPS ──── private network or proxy ──── HTTP ──── Hub daemon
 (browser)                   (user's machine)                        127.0.0.1:4300
```

### 1.2 Trust Boundaries

| Boundary | Trust level | Notes |
|----------|-------------|-------|
| Hub process ↔ local filesystem | High | Same user, same machine |
| Hub ↔ Agent daemon (UDS) | High | Same user, filesystem perms enforce access. Before it sends anything, the hub checks the socket's directory, the socket and the account of the process serving it (on Windows, of the pipe's server); the local daemon also requires the token of `auth.json` (§ 3.5) |
| Browser ↔ Hub (localhost) | Medium | Any local process can connect |
| Hub ↔ Remote (SSH) | High | SSH provides encryption + auth |
| Agent ↔ PTY | High | Same user on remote machine |
| Other device ↔ Hub (remote access, off by default) | Low until paired | A program of this machine, a private network or a proxy, brings it to the hub's second listener; `auth.json`'s token is refused there (§ 2.4) |
| Browser ↔ Internet | N/A | The hub listens on `127.0.0.1` alone. Publishing the remote access's address on the Internet is the proxy's doing, and is not advised |

### 1.3 Threat Actors

| Actor | Access | Capability |
|-------|--------|------------|
| Malicious local process | Same machine, different user | Can attempt TLS connections to the loopback hub |
| Malicious local process | Same user | Can read auth.json, DB files |
| Network attacker | On same LAN | Cannot reach 127.0.0.1 (loopback only). With the remote access on, reaches what the proxy publishes: without a pairing, the pairing screen with its files, the health answer and the try of a code; and what a link made by a paired device opens (§ 2.4) |
| Holder of a lost paired device | Its pairing | Everything the user can do in a terminal, until the pairing is removed (§ 2.5) |
| Compromised remote | Agent's SSH user | Can send crafted protocol messages |

### 1.4 Threat Matrix

| Threat | Vector | Impact | Likelihood | Mitigation |
|--------|--------|--------|------------|------------|
| Unauthorized hub access | Local process connects to WSS/HTTPS | HIGH — terminal access | MEDIUM | TLS SPKI pinning plus a browser token on every authenticated browser request/connection |
| Token theft | Read auth.json | HIGH — full access | LOW on a current install, where the hub creates auth.json 0600 and its directory 0700 whatever the umask; higher on a directory an earlier version created under a umask of 002, or one whose permissions were widened by hand | chmod 600, and on Unix the hub refuses to start when the file is group- or world-readable or writable. Windows is not checked: both checks return before doing anything there, and the file relies on the profile's default ACL; a DACL check was judged not worth its cost (#200) |
| Token planting | Write the configuration directory as another account, before the hub's first start | HIGH — the attacker chooses the credential the hub then honours, which is terminal access | LOW on a current install, where the hub creates the directory 0700 whatever the umask; higher on a directory an earlier version created under a umask of 002, or one widened by hand | The hub adopts an existing token at first start rather than refusing it, so this is takeover and not denial of service. On Unix both the desktop and the hub now refuse a directory group or other can write, before reading a token from it and before writing one into it, and the hub also refuses a directory it does not own. On Windows the protection is the single leaf handle and the profile's own ACL, since the reader inspects neither ownership nor a DACL, and the hub's check returns immediately there, which relies on the profile's default ACL (#200) |
| Spool data exposure | Read spool.db | MEDIUM — output history | LOW (requires same user) | On Unix, 0600 on every database file and its WAL files, and a 0700 state directory, both held to that at every start (§ 2.2, item 3; STORAGE.md § 2). On Windows, the profile's default ACL (#200) |
| Crafted agent messages | Compromised remote | MEDIUM — protocol abuse | LOW | Validate all agent messages, size limits |
| SSH credential theft | Read key files | HIGH — remote access | LOW (requires same user) | Use ssh-agent, never store passwords |
| DoS via large frames | Agent sends huge output | LOW — hub OOM | LOW | 10 MB frame limit (`MAX_FRAME_SIZE`): a frame past it, or one that does not decode, closes that agent's connection and no other (#763). There is no backpressure: the hub never pauses an agent's stream (§ 4.3) |
| DoS via large WebSocket messages | Local process connects to the hub | MEDIUM — hub unavailable, no access to content | LOW | Before AUTH succeeds, a message over 4 KiB is not decoded and closes its socket, and a connection still unauthenticated after a read that brings it over 64 KiB is dropped. At any time, a message over 100 MiB closes its own socket (PROTOCOL.md § 4.1) |
| Multi-device token sharing | Token copied insecurely | MEDIUM | MEDIUM | For a browser on this machine, `lasterm pair` issues an 8-digit code valid for 60 seconds and usable once. Another device pairs the same way through the remote access (§ 2.4) |
| Takeover of the remote access's port | Another account of this machine listens on it while the hub does not, and the proxy still sends devices there | HIGH — a trusted device that reconnects hands it a pairing that opens the terminals | LOW on a machine with one account | Do not trust devices on a machine others have an account on, and take the port out of the proxy while the access is off (§ 2.4) |
| Pairing code disclosure | Read `meta.db`, its WAL or a copy of it while a code is live, without reading the hub's memory | HIGH — the code is redeemed for a token | LOW | `meta.db` holds a keyed hash of the code, never the code, under a key that exists only in the hub's memory for one run (§ 2.3) |
| Hub TLS key disclosure | Read `hub-tls-key.pem` | HIGH — the holder can impersonate the hub to every pinning client | LOW (requires same user) | chmod 600. **No supported rotation exists yet (#193)**, and clearing a client's pin revokes nothing. **The invariant: never clear a pin while the compromised key can still be served** — do that and the client pins the compromised identity again. Until then, stop the hub first, then replace the key at its source: delete `hub-tls-key.pem` and `hub-tls-generated-cert.pem` for a generated identity, or replace the configured pair for an operator-supplied one — deleting the generated files does nothing when a certificate is configured, since the hub reloads the same key. Start the hub, confirm the recorded fingerprint changed, and only then clear each client's pin and let it re-pin on a first contact you are watching. Every browser exception must be accepted again |
| Protected file substitution | Any process able to rewrite a directory on the path to `auth.json`, `runtime.json`, the pinned-key store or the TLS key | HIGH — a substituted `runtime.json` or pin store points a client at a stranger's hub; a substituted `auth.json` supplies a token of the attacker's choosing | LOW | On Unix, every directory component is opened relative to the one above it, from the filesystem root, without following links, and the file is judged on the descriptor it is then read through. On Windows, ancestors and pathname-based publication remain unprotected — see § 4.4. |
| Native addon substitution | Another account replaces or rewrites the hub lock or TLS identity addon in the directory of the hub executable | HIGH — the library runs inside the hub, which holds the token and terminal authority | LOW | Every addon is authenticated against the size and SHA-256 the executable recorded when it was built, read through the descriptor it is opened with, and a missing or different one stops the start. On POSIX the file must be owned by this account, root or the executable's owner, and writable by nobody who cannot write the executable. On Linux it is loaded through that descriptor. On Windows LoadLibrary resolves the name again, so an account able to change the install directory can race the load — one that could replace the executable just as well; under `Program Files\WindowsApps`, where the Store installs it, no user account can — see § 4.5 |

## 2. Authentication

### 2.1 Local Token Auth

**Token generation (on first start):**
```
1. Generate 32 bytes of crypto-random data
2. Encode as hex string (64 chars)
3. Write to auth.json in the config dir (SPEC.md § 7): { "token": "<hex>" }
4. Set file permissions: chmod 600 (Linux/macOS). On Windows the file inherits the
   profile's ACL and nothing here sets or checks one; the profile's default ACL is
   relied on (#200)
```

**Token validation:**
- REST: `Authorization: Bearer <token>` header on every browser API request, and on the served
  assets (`/public/fonts`, `system-fonts`, `sounds`, `wallpapers`) the desktop fetches through its
  relay and hands the page as blob URLs. A browser page cannot put a header on an `<img>` or
  `@font-face` request, so it signs those URLs with the per-boot asset token
  (`GET /api/assets/token`) instead; the desktop never requests or receives that token (#194).
- WSS: First message must be `AUTH { token }`. Connection closed if invalid. The token is checked
  again before each later frame is acted on, and the socket is closed once the token no longer
  validates. Revoking a token closes the sockets it opened at once (PROTOCOL.md § 4.1).
- One bearer verdict for REST, the agent routes and the WebSocket (`judgeCredential` in `auth.ts`):
  the token store's answer when it gives one; while it cannot answer, the primary token is accepted
  on REST and the agent routes, compared with `auth.json`'s value (the store adds nothing to a token
  that never expires and cannot be revoked), and every other credential is refused unjudged; the
  WebSocket refuses the primary too then, since everything a socket serves reads the same database.
- Token comparison: constant-time (crypto.timingSafeEqual). A token the hub holds in memory — the
  primary token judged without the store, the owner token of a shutdown or quit, the asset token of a
  public URL — is compared through `tokensEqual` in `auth.ts`. A credential the store checks is
  looked up by its SHA-256 hash, which a guess cannot steer. A spec refuses a plain `===` against a
  token anywhere in the hub's sources (#514).

**Token revocation:** `DELETE /api/auth/tokens/:id` revokes a paired token, and closes the sockets it
opened. The primary token cannot be revoked: the request answers `409 PRIMARY_TOKEN_NOT_REVOCABLE`.
The desktop authenticates with it, so a revoked primary token locked the desktop out of its own hub,
and a restart did not undo it (#515). It is retired by replacing `auth.json`, below. Every request
to revoke is recorded as `token.revoke`, refused or not, naming the credential that asked (#522,
#537).

**Disconnecting a device:** `POST /api/auth/tokens/:id/disconnect` closes the sockets a token opened
and does not revoke it, the primary one included (#96), except through the remote access, which
answers `403 NOT_ALLOWED_REMOTELY` for that one (§ 2.5). It is not a barrier: whoever is at that
device can choose "Reconnect" or open Lasterm there again. Removing the device, which revokes its
token, is what keeps it out. Each 200, 403 and 404 of the route is recorded as `token.disconnect`. Settings ›
Devices lists the devices and does both. A browser's name there is the one it gave itself when it was
paired, at most 64 characters shown as text, or the address it paired from: it helps to tell devices
apart and proves nothing.

**Token rotation:** there is none. No command replaces the token, and no broadcast tells connected
clients to re-authenticate. Replacing it today means stopping the hub, removing `auth.json`, and
starting again, which invalidates every pairing, those of trusted devices (§ 2.4) included. The next start records the replacement as
`token.rotate` (§ 7.1). No issue tracks a token rotation; replacing the TLS key is part of **#193**.

### 2.2 Startup Security Check

On every hub start:

```
The permission checks below — items 1 to 3 — are Unix-only: each returns immediately on
Windows, which relies on the profile's default ACL (#200). The token-format check in item 4
runs everywhere.

1. Check the configuration directory holding auth.json, before reading a token from it
   and before writing one into it
   - If group- or world-writable, not a directory, or owned by another user: HARD FAIL
   - Expected: 0700, owned by the user running the hub
   - This is one lstat of that directory. An ancestor able to rename or replace it
     defeats the check; establishing more would need the descriptor walk that
     `lasterm-protected-fs` performs, and that crate is Rust

2. Check auth.json permissions
   - If group- or world-readable or writable (g+rw or o+rw): HARD FAIL — refuse to start
   - If not a regular file, including a symlink: HARD FAIL
   - Expected: 0600 (-rw-------)

3. Check the state directory holding meta.db, spool.db, the TLS key and hub-key, as soon as
   the hub lock is held, before a log, the TLS key or a database is opened in it (#536). A
   start that loses to a running hub changes nothing there (#133)
   - If not a directory, including a symlink: HARD FAIL. The TLS key writer never
     accepted a linked one either
   - If owned by another account, root included: HARD FAIL. Whoever owns the directory
     can replace anything in it, and lasterm does not change another account's
     directory. The TLS key writer already refused it; this refusal comes first and
     names the fix: have that account hand the directory over, or set XDG_STATE_HOME
     to a directory this account owns
   - If this account owns it and group or others have any permission on it: tightened,
     every group and other permission removed and the owner's left as they are, as the
     addon cache was before #889. That is a directory an earlier version made under a loose
     umask, or one made by hand. If the mode does not change — a filesystem that
     ignores chmod: HARD FAIL
   - Expected: 0700 (drwx------), owned by the user running the hub. The hub creates it
     0700 wherever it first makes it (#352)
   - One lstat, in `state-dir.ts`, with the same limit as item 1: an ancestor able to
     rename the directory defeats it
   - The database files inside are held to 0600 whenever they are opened (STORAGE.md § 2)

4. Verify auth.json contains valid token (64 lowercase hex characters, as the hub generates)
   - If missing: generate one
   - If present but not JSON, or not 64 lowercase hex characters: refuse to start, naming the file. A hub that quietly
     replaced an unreadable token would invalidate every paired client without saying so.
```

### 2.3 Multi-Device Pairing

**Problem:** Second device needs the token. Copying files manually is insecure.

**Solution: One-time pairing code**

```
Device A (has token):
  $ lasterm pair
  Pairing code: 84729316
  Expires in 60 seconds.
  Enter this code on the other device.
```

The other device is a browser of this machine, or one that opens the remote access's address
(§ 2.4). The hub itself listens on `127.0.0.1` alone: do not open a LAN port for it.

A pairing ends with the hub's run: the next start invalidates it. The exception is a device paired
through the remote access with the box "Trust this device" ticked, whose pairing outlives restarts.

**How a code is stored.** `meta.db` holds an HMAC-SHA-256 of each code, never the code, and
verification looks a code up by that value, as the token store does with a token's hash (#521). The
key is 32 random bytes the hub draws when it starts and holds only in memory. It is never written to
a file, and a restart discards it along with every code that run issued and nobody redeemed: those
can no longer match anything, and the hub deletes them as it starts.

The key is what makes the hash worth having. There are 10^8 codes, so an unkeyed SHA-256 of one is
found again by hashing them all, in less time than the code lives: stored that way, the hash would
be the code under another name. Keyed, the stored value gives a reader nothing to test a guess
against.

What this addresses is narrow, and this is all of it: someone who can read `meta.db` — the file, its
WAL, a backup or a sync of the state directory — during the minute a code is live, but cannot read
the hub's memory. Until #521, such a reader could redeem the code and receive a token. On Unix only
the owner reaches `meta.db`: the file and its WAL files are 0600 and the state directory 0700, both
held to that at every start (§ 2.2, item 3; STORAGE.md § 2). A copy taken out of that directory keeps
0600, but a backup tool may not. On Windows it relies on the profile's default ACL, as `auth.json`
does (#200).

It does nothing against a process running as the same user, which can read `auth.json`, whose token
already opens everything a pairing would, or the hub's memory. It does not change what bounds a guess
at the verification endpoint either: 8 digits, 60 seconds, one use, three codes at once and ten
attempts a minute from an address, or from the whole remote access (§ 6). And a code that has expired or been redeemed is worth
nothing, so the one minute is all there is to protect.

### 2.4 Remote access

Off by default. Turned on in Settings › Devices, or with `[access]` in `config.toml`
(CONFIG_REFERENCE.md), it makes the hub also listen, in plain HTTP, on `127.0.0.1` and the port given
there, for what a private network (Tailscale, for example) or a proxy of this computer sends it. That
program gives the devices HTTPS, under the address written in `[access]`. The hub obtains no
certificate and opens nothing to the network by itself.

**What comes through it is told by the socket that listener accepted**, never by an address or a
header: a proxy makes every request look local, and every device appears as `127.0.0.1` in the logs.
There:

- the token of `auth.json` is refused as an unknown one is, and so is a download link made with it.
  A pairing is accepted on both listeners, wherever it was made;
- `POST /api/quit`, `POST /api/shutdown` and `PUT /api/access` answer `403 NOT_ALLOWED_REMOTELY`
  before any credential is looked at. The access is turned on, changed and turned off on this computer;
- the desktop application cannot be disconnected. Everything else is as on this computer: **a paired
  device can do whatever the user can do in a terminal here**, and see and remove the other devices;
- at most 256 connections are kept, counted as they are accepted, and a WebSocket from which
  nothing comes after two pings in a row, 30 s apart, is dropped 30 s after the second (PROTOCOL.md
  § 4.1).

The address is accepted as an origin while the access is open. Turning it off, or changing its port or
its address, ends every connection it carried, downloads included, and leaves this computer's alone.
A port that cannot be had blocks the access, which says so and tries again every minute; the hub takes
no other port.

**Trusting a device.** The pairing screen offers there, unticked, to trust the device for
`[auth] token_ttl_days` (90 by default) without use, or until it is removed when that is 0. Such a
pairing outlives a restart of Lasterm. A sign-in, a request or a message of an open window counts as a
use; a download link, an answer to a ping and a page's own PING do not.

Two pieces of advice follow from who may hold the port while Lasterm does not (stopped, the access off
or blocked, the port changed). Another account of this computer can then listen on it, and the proxy
sends it the devices under the trusted name; one that reconnects gives it its pairing.

- **If other people have an account on this computer, do not trust devices.** Without trust, a pairing
  taken this way is dead at Lasterm's next start.
- **Take the port out of the proxy while the access is off, and the former port when it changes**,
  whether devices are trusted or not.

A failure the hub did not foresee names what failed. Whoever no check accepted is told only
`INTERNAL_ERROR`; the log has the details. The hub sends no `Strict-Transport-Security`: browsers
ignore it on `127.0.0.1`, and under the proxy's name it would force HTTPS on every other port of that
name.

### 2.5 A lost or stolen device

1. On the computer, choose "Turn off" in Settings › Devices › Remote access: every remote device is
   cut at once. Go on only once the page says "Off". Otherwise, as when `config.toml` is damaged, the
   access may still be open: stop Lasterm, write `enabled = false` under `[access]` in the file,
   repairing it if need be, and start it again.
2. In Settings › Devices, remove the lost device, and any other you do not know: it may have paired
   some. A removed pairing is refused at once and after any restart, trusted or not.
3. Turn the access on again.

Restarting Lasterm alone is not enough: a trusted pairing outlives it. The lost device cannot
disconnect the desktop application meanwhile. It can disconnect a browser window of this computer:
without the desktop application, start by stopping Lasterm, writing `enabled = false` under `[access]`
in `config.toml` and starting it again, then go on with step 2.

This holds against someone who picks the device up and uses the page. Someone who worked in its
terminals acted as this account: they could read `auth.json`, and what they started or changed stays. Then
also replace `auth.json` (§ 2.1), which ends every pairing, and look for what they left: neither the
removal nor a new `auth.json` undoes it.

## 3. SSH Security

### 3.1 Authentication Methods

| Method | How | Security level |
|--------|-----|---------------|
| **ssh-agent** (recommended) | Hub uses running ssh-agent via `SSH_AUTH_SOCK` | HIGH — keys never touch disk via lasterm |
| Key file | Hub reads private key path | MEDIUM — key on disk. The hub reads it at each connection and does not copy it; a key uploaded through the key browser is written into `~/.ssh` (§ 3.2). A key that needs a passphrase is signed by the running ssh-agent instead when the agent holds that same key, and no passphrase is asked (§ 3.2) |
| Password | Hub sends password over SSH | LOW — password in memory (not stored) |

**MVP:** Support all three. Recommend ssh-agent in UI. Never store passwords in meta.db.

### 3.2 SSH Key Handling

- A key a host names by path stays where it is: meta.db stores the path (`hosts.ssh_key_path`), and
  the hub reads the file at each connection (`buildSshConnectConfig`, `session/ssh-agent.ts`)
  without copying it.
- The one place lasterm writes an SSH private key is the key browser's upload, `POST /api/ssh-keys`
  (`api/ssh-keys.ts`). It writes the uploaded bytes unchanged (a passphrase-protected key stays
  encrypted) to `~/.ssh/<file name>`, or to a subdirectory of `~/.ssh` the request names, created
  0700 when it is missing. A name or directory that would leave `~/.ssh` is refused, and so is a
  name already taken (409). It accepts at most 100 KB, and only what ssh2 parses as a key or reports
  as encrypted. The file is created with the umask's mode, then set to 0600; on Windows that sets
  nothing, and the file has the profile's default ACL, as `auth.json` does (#200). No other code
  path writes an SSH key: a remote deploy uploads the agent binary alone (SPEC.md § 3.5).
- Listing keys (`GET /api/ssh-keys`) creates `~/.ssh` 0700 when it is missing, and reads every
  regular file of up to 1 MB in the directory it lists, to show its algorithm and fingerprint;
  `*.pub`, `known_hosts`, `known_hosts.old`, `config` and `authorized_keys` are skipped. `DELETE /api/ssh-keys`
  removes the file it names from `~/.ssh` or from the subdirectory named, without checking that
  the file is a key.
- Passphrase: asked of the person before anything is dialled (§ 3.3c), never written to disk. It is
  kept in the hub's memory, per host, for 60 s, or 15 min when the person asks to remember it, so
  that a reconnect needs no prompt (§ 4.3). One that does not decrypt the key is dropped from there
  at once and asked for again, until one does or the person cancels (#812)
- Key auth signed by the agent (#876): when a host's key file needs a passphrase and the running
  ssh-agent holds the same key, the agent signs and no passphrase is asked, as OpenSSH uses the
  agent's copy of an `IdentityFile` key. On by default, with no setting
  (`session/key-agent-signer.ts`):
  - **The identity does not change.** Only the configured key is offered to the server, as
    `IdentitiesOnly yes` would: the agent's other keys would log in as someone else, and spend the
    server's `MaxAuthTries`. A sign request for another key is refused before it reaches the agent.
  - **Matched without the passphrase**, before anything is dialled: the key's public half is the
    public section an `openssh-key-v1` file keeps in clear, or else `<key>.pub`, compared with the
    identities the agent lists, which it has 3 s to do. A legacy PEM key without `.pub` cannot be
    matched and keeps its prompt; so does a key that needs no passphrase, which is signed from its
    file as before.
  - **Nothing is written to the agent.** The hub asks it for its identities and for signatures,
    never to add or remove a key, and never forwards it. A key added with `ssh-add -c`, or a
    hardware key behind the agent, shows the agent's own confirmation or touch request instead of
    the passphrase prompt.
  - **`IdentityAgent none`** in the block a host's `~/.ssh/config` alias (`ssh_config_host`)
    resolves to keeps the agent out of it: the first value found in a `Host` part that applies, the
    lines before any `Host` included, as ssh(1) resolves it. `Match` blocks are not evaluated and
    `Include` is not followed. Other values change nothing: the agent is the one of § 3.1.
  - **An agent that does not sign** (gone, no longer holding the key, or refusing) ends that
    connection. It is closed, the passphrase asked for, and the host dialled again with the file
    (§ 3.3c).
  - The security log says which signed (`signer`, § 7.1), never which key.
- ssh-agent: preferred — lasterm just requests signing, never sees key material

### 3.3 Known Hosts

- A host key is trusted for its route, in meta.db: nothing is accepted until someone accepts it, and a key that changes under an accepted one stops the connection, unless it is the key the person last accepted for this host on this route earlier in the hub run ("trust for this run", below).
- A route is the target hostname and port plus its declared jump: direct, a saved jump's id and current address, or a spec's hostname and port. User names are not part of the route. The run-long trust cache holds, per saved host and route, the key last accepted for this run there (a later answer for that host and route replaces it), for sessions, reconnects and connection tests alike: a key accepted for this run for one host is never trust for another host on the same route, which decides its own key from its own pin. For the target key, the order is: a revocation, then the host's own run-long acceptance for the route, then its pin.
- Editing the target route clears its target pin in the same update; changing the jump also clears its spec jump pin. Editing a saved bastion's address clears its dependents' target pins; deleting it clears both dependent pins. Label and user edits preserve pins. Pin reads and writes check the route the connection was prepared for: an attempt whose target pin write is refused because the route was edited meanwhile ends and asks the person to connect again; one that needs no write completes on the route it was prepared for, and a jump pin that can no longer be recorded after the session is up leaves the session running with that jump unpinned, so its key is checked again on the next connection. Pins recorded by a version before route-bound trust carry no route and are taken as belonging to the host's route at upgrade: a pin an earlier version left stale (#684) matches only a route presenting that exact key; any other target key is handled as on any pinned host: refused when `known_hosts` marks it `@revoked`, accepted when it is the key that host last accepted for this run on that route, otherwise a mismatch question in a Connect or a connection test, and a refusal in a reconnect, which asks no host-key question.
- On a first connection the fingerprint is shown and the answer is the person's: trust permanently, trust for this run, or refuse. Trust for this run holds for that saved host on that route until the hub ends, the host is deleted, or a later answer for that host and route replaces it, and is accepted before the host's pin. The exception is `[ssh] trust_known_hosts` (below): with it on, a session, and the host dialog's connection test, accept without asking a key `known_hosts` already trusts.
- `~/.ssh/known_hosts` (and `known_hosts2`) are **read** to tell the person what their own SSH files already hold: "This exact key is already in `~/.ssh/known_hosts:10`." The hub cannot tell whether OpenSSH is configured to use these files, so it says where it found the key and no more. These files are never written — what OpenSSH trusts is OpenSSH's to record.
  - Hashed names (`HashKnownHosts yes`, the default on many distributions), `[host]:port`, comma-separated patterns, wildcards and negations are all read as `sshd(8)` defines them. A parser that missed them would report "unknown host" on a machine that knows the host perfectly well.
  - `@revoked` is a refusal, not a hesitation: on every connection — session, reconnect, connection test, bastion — a key marked revoked in a `known_hosts` file the hub can read stops it and no prompt offers to trust it, even when that key is pinned in meta.db or was accepted earlier in this hub run. It is looked up under the host's address and its `~/.ssh/config` alias. A file that exists but cannot be read is skipped as a missing one is, so a revocation in it is not seen.
  - `@cert-authority` delegates to a signature this does not check, so such a line says nothing about the key in hand and is ignored.
  - A host known there under a **different** key is shown as the warning it is, and never offered as a reason to trust.
- `[ssh] trust_known_hosts` (default `false`) lets someone say, once and in front of the evidence, that a key found in the `known_hosts` files the hub reads needs no second question. It applies only to first connections, where the attempt found no pin: a key that changes under a pin is asked about in a Connect or a connection test, and refused by a reconnect, unless it is the key that host last accepted for this route earlier in the hub run. A session accepting this way still pins the fingerprint in meta.db, so the trust decision is recorded here and survives a later edit of `known_hosts`. The connection test pins it the same way on a saved host's saved route; on a new host or an edited route it records no trust for the key, which only lets that test through: a key nobody was asked about is never cached for the run. The dialog offers to turn the setting on only for a first connection, the only case it applies to.

### 3.3b Jump hosts (ProxyJump)

The host dialog's connection test travels the declared jump with a session's jump resolution, bastion authentication and bastion key rules: it refuses an unknown bastion without asking about its key (its password or passphrase may already have been asked for, as in a session), and pins the jump key only after success, as a user-made session does; a spec key is recorded only on a saved host whose current route equals the tested route. For the target, a key `known_hosts` marks `@revoked` is refused, whether or not the test already trusts it; a key it already trusts (the saved host's pin on its saved route, or a key accepted earlier in this hub run for that host id on that tested route) is accepted, and another is asked about, with what `known_hosts` holds for it under the address and the `~/.ssh/config` alias, as a session's question says. Under `trust_known_hosts`, a first target key `known_hosts` trusts is accepted without asking, as a session accepts it. A target key accepted for good is recorded on the saved host only when the test used that host's saved address and jump. Other target keys accepted through the question are cached for this hub run for the host id the test names and the tested route; a key accepted without asking is not. The host dialog names a new host by a fresh id for each test, so there such an answer, "Trust Permanently" included, lets only that test through, and the host once saved decides its own first connection. Jump keys have no run-long acceptance: a jump key that differs from the jump's pin is refused without a question. Each test route is bounded and closed after its attempt.

- A host may be reached through another: the SSH connection to it is carried inside a channel opened on a bastion, so the target needs no route of its own.
- The jump is named **either** as a host this hub knows — which brings its own authentication and its own pinned host key, described once — **or** as a `user@host:port` spec, which authenticates through the SSH agent and is pinned on the host that jumps through it (`hosts.ssh_proxy_fingerprint`).
- A saved bastion reached with a user or port of its own (`relay@gw:2200`, #1047) is dialled at its address with the user and port the `ProxyJump` writes. On the saved host's own port its pin is still the one used; on another port it is another server, and its key is pinned in `hosts.ssh_proxy_fingerprint` on the host that jumps through it, which a change of the jump's port, or of the bastion's address, clears. Revocation under the bastion's alias applies either way.
- A saved bastion is dialled directly, ignoring its own jump declaration. Its pin is usable and writable as a bastion only when its saved route is direct at that address.
- **The jump's host key is verified like any other.** It is matched against what is already trusted for it: its pin, or `known_hosts` when `[ssh] trust_known_hosts` allows. A jump nothing trusts yet is **refused**, with a message saying to connect to it once as a saved host and choose that host as the jump, and a jump key `known_hosts` marks `@revoked` is refused even when pinned, with a message naming the revocation. A first connection is a question for a person, and this one happens on the way to somewhere else, where nobody is looking.
- A chain (`ProxyJump a,b`) is refused rather than half-honoured: taking only the first hop would connect somewhere nobody asked for.
- The bastion's connection ends with the connection it carries, however that one ends — closed by the hub, lost, or failed: nothing is left logged in with nothing going through it. Ending it changes nothing about what the security log says ended the carried connection (#609).
- Every connection to a jumped host goes through its jump, reconnects included, so a host reachable only from the bastion is never dialled directly. A reconnect pins nothing: the jump's key must match what is already trusted for it (#609).

### 3.3c Questions for a person

A wait on a person does not expire. What must be bounded is what a machine waits for from another machine, where anything can happen — dialling, the SSH handshake, the agent's answer to a SPAWN, teardown confirmation — and those keep their bounds.

A deadline on a human decision throws away the answer that arrives a second later, and teaches the one lesson a security question must never teach: answer without reading. So the host-key question, the password and passphrase questions, and the remote-agent-binary question wait for as long as they take.

That is only safe because none of them holds anything open while it waits:

- A password or passphrase is asked **before anything is dialled** (`buildSshConnectConfig` prompts, then connects). A password the server refused is asked for again only once that connection is closed, and the host is dialled again with the new one (`password-auth.ts`, #815). Likewise, a key's passphrase that the SSH agent was to make unnecessary is asked only once the connection the agent did not sign for is closed, and the host is dialled again with the file (`key-agent-signer.ts`, #876). Not within that connection: ssh2 bounds a handshake (`readyTimeout`), and a person's answer is not.
- A host key is asked **after the verifier refused it** and the client was destroyed.
- The remote agent binary is found over a live connection — so that connection is **closed before the question is asked**. The deploy hands back what it saw (`AgentBinaryDecisionNeeded`) instead of asking from inside itself; the caller closes, asks, and connects again with the answer.

**A resumed attempt re-reads the remote binary.** The person answered about the hash they were shown, and a binary that changed while the question was open was never the one anybody approved: the attempt that resumes compares what it finds against the approved hash and asks again if they differ.

**The hub keeps one agent hash per host** (`hosts.agent_sha256`): the one a person approved for good, or that of the hub's own copy once a connection that deploys installed it, replaced another with it or found it already there (#1339). A connection that deploys nothing keeps none. When it has no copy of its own and none to download, as in a development build, the hub takes an agent with that exact hash without asking, and asks about any other, unless a person trusted that one until the hub stops. A packaged hub downloads the copy it lacks; when that fails, a connection that deploys is refused (`AGENT_NOT_AVAILABLE`), whatever hash is kept.

**For a host's logs, the hub runs the program at the path its connection settled on** (#1339), where it deployed, checked or started the agent: whatever file is there at that moment, its hash not checked again. A connection made without deployment settings runs the `lasterm-agent` of the host's `PATH`, unchecked, as it does to connect. One that settled on no path, as when a hub restarts while the host still holds terminals, runs the installed agent only if its hash is the one kept for the host, or the one checked for the daemon it reached; else the logs are refused.

What ends such a wait, since time does not: the answer; the person leaving (their client is gone and no other can route the prompt, so the context is cleared and every prompt it holds resolves); an explicit cancel; the hub quitting. A **reconnect** asks nobody at all — it runs while the person may not be looking — so a binary nothing trusts ends the reconnect rather than deciding for them.

Elevation keeps a bound: its connection is the session the person is already using, not something the question opened.

### 3.4 Agent Launch Security

**Remote (SSH stdio):**
```
ssh user@host "lasterm-agent --stdio"
```

- Agent runs as the SSH user (no privilege escalation)
- Agent has no network listener (stdio only)
- Agent spawns PTYs as the same user
- Hub controls what commands agent receives (validated protocol)

**Remote (daemon, where the host keeps one, #79):**
```
lasterm-agent --daemon --socket ~/.local/state/lasterm/agent.sock --idle-timeout 1800
```

(`$XDG_STATE_HOME/lasterm/` instead, where the remote sets it.)

- Started over SSH by the hub, detached, as the SSH user; on a host that lingers, in a systemd user
  scope of its own (SPEC.md § 3.2, #600)
- Listens on a Unix socket in a 0700 directory, never on the network. The hub reaches it through
  the SSH connection it already holds (`direct-streamlocal`), so no port is opened. Where the SSH
  server refuses that channel, `lasterm-agent --attach`, run as the account in an exec channel,
  relays the socket: the socket's own access rules admit it, it grants nothing the account lacks,
  and it reads none of the bytes, AUTH included (#755)
- The hub's AUTH carries an empty token and the hub key: the hub's token never leaves its machine.
  A remote with an `auth.json` of its own, because a hub runs there, refuses it (§ 3.6). Whoever
  reaches the socket is already that user
- Exits by itself after 30 minutes holding no terminal with no hub connected
- On a Windows remote it listens on the account's default named pipe, whose DACL admits its owner
  alone (`D:(A;;GA;;;OW)`; for an elevated administrator's session, Windows makes the
  Administrators group the owner of what it creates), logs to `%LOCALAPPDATA%\lasterm\logs`, and is started broken away
  from the SSH session's job (`--detach`). The hub reaches it only through the relay, run as the
  account (#755)

**Local (daemon mode):**
```
lasterm-agent --daemon --socket $XDG_RUNTIME_DIR/lasterm/agent.sock
```

- Daemon spawned detached by hub via `connectOrLaunch()` (survives hub restart)
- Listens on UDS only — no TCP listener, not reachable from network
- Runs as the same user as the hub (inherited from parent process)
- The socket is 0600, in a directory that both the hub and the agent require to be the user's own
  and closed to everyone else; the hub also checks the process behind the socket (§ 3.5)

### 3.5 Daemon Socket Security (UDS / Named Pipe)

The agent daemon communicates with the hub over a Unix domain socket (Linux/macOS) or named pipe (Windows).

**Socket paths:**
- Linux: `$XDG_RUNTIME_DIR/lasterm/agent.sock` (typically `/run/user/<uid>/lasterm/agent.sock`), or
  `/tmp/lasterm-<uid>/agent.sock` when `XDG_RUNTIME_DIR` is not set (`socket-path.ts`)
- Windows: `\\.\pipe\lasterm-agent-<username>`

**What the hub checks before it sends anything.** The first frame the hub sends is the AUTH that
carries the token of `auth.json`; terminal input and spawn requests, which can carry an elevation
password, follow it. So the endpoint is checked first (`local-agent-endpoint.ts`). One that fails
is refused with `LASTERM_LOCAL_AGENT_ENDPOINT_REFUSED`, naming the path and what is wrong with it:
nothing is sent, and the hub does not start an agent in its place.

- **Unix, the directory.** Before connecting and before starting an agent, `lstat` of the socket's
  directory must show a directory, not a symbolic link, owned by the hub's uid, with no permission
  for group or others (`mode & 0o077 == 0`). A missing one is created 0700, then looked at again and
  judged as if it had been found: a directory that appeared between the two looks gets no
  exemption. `/tmp/lasterm-<uid>` is held to the same rule, and the hub does not fall back to
  another location when it fails
- **Unix, the socket.** `lstat` of the socket must show a socket owned by the hub's uid
- **Unix, the process.** The hub's native addon (`lasterm-hub-lock`) connects, and the peer's
  credentials (`SO_PEERCRED`) must name the hub's effective uid. Node has no call for this, so it
  receives the connection as a descriptor only once the check has passed
- **Windows, the process.** The addon opens the pipe at `SECURITY_IDENTIFICATION`, takes the server's
  process id (`GetNamedPipeServerProcessId`), opens that process and its token, and requires the
  token's user SID to be the hub's own. Only then does Node receive the pipe

**What the agent checks before it binds.** On Unix the daemon holds its socket's directory to the
same rule before it removes a leftover socket file or binds (`socket_dir.rs`): a missing directory
is created 0700, and one that is a symbolic link, not a directory, owned by another uid, or open to
group or others is refused. The socket is set to 0600 once bound. On Windows the pipe is created
with a DACL of one ACE, allowing the pipe's owner (SDDL `D:(A;;GA;;;OW)`), and the owner is the
account the agent runs as (its token's default owner). The first instance is created with
`FILE_FLAG_FIRST_PIPE_INSTANCE`, so the daemon refuses a pipe name that another server already
holds rather than adding an instance to it. Tests pin the DACL, the owner and that refusal.

**Authentication.** Filesystem permissions are the first boundary. Every daemon refuses a connection
whose first frame is not an AUTH carrying a hub key, and closes it after 5 s without one (§ 3.6).
The second boundary is the token: a daemon that has an `auth.json`, which the local one reads from
the same configuration directory as the hub, also refuses an AUTH that does not carry that token.
One whose `auth.json` is missing beside a `meta.db`, unreadable or malformed refuses every
connection. A remote daemon is sent an empty token, since the hub's token never
leaves its machine, so its boundary is the socket's directory alone (§ 3.4, PROTOCOL.md § 3.1b).

**Connection model:**
- A daemon serves several hubs at once, and every channel has exactly one owner, the hub that
  spawned it. A new connection replaces only the same hub's previous one, which is told so with
  `DISPLACED` (§ 3.6, PROTOCOL.md § 3.1b)
- Stale socket detection: a daemon removes a socket file nobody answers on before it binds, and
  refuses to take one that another daemon still serves (#454)

### 3.6 Hub identity on a shared daemon (#127)

One daemon can be reached by several hubs of the same account: a test instance beside the real
one, each with its own state directory and lock, or two machines reaching one remote host. Before
#127 whichever connected last saw every channel, and received the output queued while nobody was
connected. Channels belong to a hub, since they live in its `meta.db`, so the daemon now keeps them
apart by who spawned them.

**The key.** Each hub has a key: 32 random bytes as 64 lowercase hex characters, created once in its
state directory as `hub-key` and read on every start after that. It is created mode 0600, written
whole before it takes its name; on Windows it relies on the profile's default ACL, as `auth.json`
does (#200). The hub sends it in the AUTH of every daemon connection, local and remote (PROTOCOL.md
§ 3.1b). The daemon keeps only its SHA-256, the owner id, and compares owner ids in constant time;
its logs may show the owner id's first 8 hex characters. The hub never logs the key, and an error
about the file names the file without quoting it.

A `hub-key` that holds anything but a key stops the hub from starting, naming the file. It is not
replaced: a new key is a new owner, and every channel the old one owns on every daemon becomes a
stranger's, out of this hub's reach, with nothing to say why. Deleting the file is how a hub takes a
new identity on purpose, at that price: the old key's channels stay on their daemons, counted among
"other hubs" there, until those daemons stop.

**What it protects.** Misrouting, and another legitimate hub on the same account. A hub sees, drives
and receives the output of its own channels only: another owner's channel answers exactly as an
unknown one does, its output is queued for its owner alone, and a stop that would end it has to be
forced (PROTOCOL.md § 3.17).

**What it does not protect.** It is not a signature, and it is not a boundary against the account
itself. Whoever reaches the socket already is that OS user, and could read `hub-key` from the state
directory, or replace the agent binary. A remote host that is compromised learns the key of every hub
that reaches it, which lets it claim those hubs' channels on daemons it can already reach, and
nothing more; the same key sent to several remote hosts also lets them recognise the same hub. A
connection that does not open with an AUTH carrying a key owns nothing: the daemon refuses it with
an `ERROR` and closes it, before it is told of any channel (PROTOCOL.md § 3.1b).

**Identities that were rejected.** The TLS key: rotating it (#193) would orphan every channel. The
primary token: every hub reading the same `auth.json` shares it, and replacing it (§ 2.1) would orphan
every channel too. The primary token also stays on this machine: a remote daemon's AUTH carries an
empty token and the hub key only. A daemon without `auth.json` accepts it, having no token to check.
A daemon that holds one refuses it, and so does a daemon that means to refuse everyone, its
`auth.json` missing beside a `meta.db`, unreadable or malformed: its expected token matches nothing,
not even an empty one. Before #127 no hub sent an empty token, and that marker matched one.

### 3.7 The desktop's raise endpoint and folders from File Explorer (#1236, #1237)

A second start of the desktop reaches the running one on its raise endpoint: on Windows the pipe
`\\.\pipe\<channel>-desktop-raise-<user>`, created with a DACL of one ACE allowing its owner
(`D:(A;;GA;;;OW)`), on Unix a socket in the user's own runtime directory. Besides `raise-v1` it
carries `open-v1 <path>` and `open-profile-v1 <id> <path>`. The trust runs both ways. The owner
DACL keeps other accounts from connecting to the primary. In the other direction, before writing a
folder, the second start opens the pipe at `SECURITY_IDENTIFICATION` and requires the process named
by `GetNamedPipeServerProcessId` to run as its own user, so a pipe squatted by another account
receives no path. The primary bounds both frames and checks for an existing drive-letter directory
of at most 258 UTF-16 units before queuing it. It rejects paths containing `${` or `\\`. A named
request also requires a valid profile ID. The hub checks locality and revalidates the named
profile's eligibility at spawn resolution. Named requests cannot override the profile's launch
options or reopen an ended terminal. The selected directory controls the initial working directory.
The per-user package snapshot contains display names and IDs only and grants no launch authority.
EXPLORER-OPEN-IN in `docs/decisions.md` holds the whole contract.

## 4. Data Protection

### 4.1 At Rest

| Data | Location | Protection (MVP) | Protection (P2) |
|------|----------|-------------------|-----------------|
| Auth token | auth.json | chmod 600 | OS keychain |
| Hub key | `hub-key` in the state dir | chmod 600; on Windows the profile's default ACL (§ 3.6) | — |
| Pairing codes | meta.db | HMAC-SHA-256 under a key held in memory for one hub run, never the code (§ 2.3) | — |
| SSH key paths | meta.db | chmod 600 on DB | SQLCipher |
| Host configs | meta.db | chmod 600 | SQLCipher |
| Terminal output | spool.db | chmod 600 | SQLCipher |
| Snapshots | spool.db | chmod 600 | SQLCipher |
| Recordings waiting to be saved (#80): what a recorded terminal printed, secrets included, never its input | spool.db, until discarded or saved through the save dialog; a download without that dialog keeps it until Discard (STORAGE.md § 4.3) | chmod 600 | SQLCipher |
| A saved recording | the `.cast` file the user chose | The file system's, as the user saved it | — |
| Downloads of the desktop's engine (#840): the names and paths of the files on the host and here, the host's name, never their content or a token | `downloads/` in the desktop's data folder (SPEC.md § 7), until each one ended and the app started again | chmod 700 on the folder, 600 on the files; on Windows the profile's default ACL | — |
| Config prefs | config.toml | Standard file perms | — |
| SSH private key uploaded through the key browser | `~/.ssh/<name>`, the bytes as uploaded (§ 3.2) | 0600 once written, on Unix; on Windows the profile's default ACL | — |
| Client token and UI state | `localStorage` of the browser for the hub's origin, or of the desktop's webview: the token (`lasterm_token`), the tab layout, the terminal search history | The browser or webview profile's own protection; nothing here encrypts it | — |
| Web UI files (PWA) | The browser's Cache Storage for the hub's origin | Only the build's hashed static files: the service worker never caches `/api/*`, `/ws`, `/public/*`, `index.html`, or any request carrying credentials (SPEC.md § 3.4) | — |

### 4.1b Session recordings (#80)

- **What is captured.** The output the hub receives for a recorded terminal, its size changes and
  its exit status. Not the input messages; but a shell echoes what is typed, so a typed command, and
  a secret a program prints or echoes, are in the recording. A password typed at a prompt that does
  not echo is not.
- **When.** Only when the user starts it from a pane, or sets `record_terminals` for every host, a
  host or a terminal; off by default. A pane shows REC, and its tab a dot, while it records.
- **Where.** In spool.db (STORAGE.md § 4.3), under the same file protection as terminal output,
  until the user discards it, or saves it through the save dialog to a file they choose. A browser
  without that dialog downloads the file and keeps the recording until Discard: nothing tells the
  page the download succeeded. Nothing is sent anywhere.
- **Who can read it.** Any client holding the hub's bearer, as for terminal output: every
  `/api/recordings` route and `POST /api/channels/:id/recording` is under the global bearer check;
  no asset token opens them.
- **Deletion.** Save (through the native save dialog) or Discard deletes the hub's copy, in bounded
  batches; a deletion cut short is finished by the next GC pass or hub start. No age or size rule
  deletes a recording silently: the storage cap refuses and ends recordings instead.

### 4.2 In Transit

| Path | Encryption | Notes |
|------|-----------|-------|
| Desktop, CLI, dev proxy ↔ Hub | TLS, key-pinned | The peer key must match `runtime.json`'s recorded SPKI. This is **key** identity, not certificate identity: these clients accept when the handshake proves possession of that key and refuse otherwise, with chain, expiry, hostname and trust roots taking no part. An expired certificate over the pinned key connects |
| Browser ↔ Hub | TLS, **not pinned** | A browser applies its own trust decision — its root store, or an exception the user accepted for the hub's self-signed certificate. It does not read `runtime.json` and does not check the recorded key, so a certificate the browser trusts for another reason is accepted. What bounds the exposure there is that a browser pairing does not outlive the hub run it was made against, unless its device is trusted (§ 2.4), which only the remote access offers |
| Other device ↔ proxy | HTTPS, the proxy's | Its certificate and its name are the proxy's own; the hub takes no part in it (§ 2.4) |
| Proxy ↔ Hub (remote access) | None (HTTP) | On this computer's loopback only |
| Hub ↔ Agent (daemon) | None (UDS) | Kernel-only IPC, same user, no network transit |
| Hub ↔ Agent (SSH) | SSH, with ssh2's default ciphers | The hub sets no `algorithms`, so the cipher is negotiated from ssh2's defaults: AES-GCM (128, 256), AES-CTR (128, 192, 256) and ChaCha20-Poly1305 |

**Note:** both of the hub's listeners bind `127.0.0.1`. A client on another machine reaches the hub
through the remote access (§ 2.4); a listener that the network reaches directly is not built (#96). A configured certificate is used as supplied; otherwise the hub generates its own key **once** and
keeps it, and **reuses a stored leaf over that key while it can still serve, reissuing over the same
key when it cannot**. The key is what stays fixed; the leaf is not. A new leaf is signed when the
stored one is absent, unreadable, belonging to another key, expired or within seven days of it,
dated in the future, or no longer matching the shape a generated leaf must have.
**That decision is taken when the hub starts, and not again while it runs** — a hub up for longer than
its leaf's remaining validity serves an expired certificate until it is restarted, which browsers
refuse and pinning clients do not care about (#193). A
client pins the key, so a reissue costs it nothing; a browser that accepted the certificate is asked
again, which is now roughly every two and a quarter years rather than every restart.

### 4.3 In Memory

- Auth token: kept in memory for comparison
- Hub key: read once at start and kept for the run, to put in each daemon connection's AUTH (§ 3.6)
- Pairing-code key: 32 random bytes drawn at each hub start, never written; a restart discards it (§ 2.3)
- SSH passwords: cleared after authentication (not stored). One the server refused is replaced by
  the one asked for next, and none is kept for a reconnect, which therefore cannot use one (#815)
- SSH key passphrases: kept per host for 60 s, or 15 min when the person asks to remember it, so
  that a reconnect needs no prompt; a reconnect uses only what is kept, and never asks. One that
  has expired is removed the next time the hub looks for that host's passphrase, and stays in
  memory until then (`ssh-connection-manager.ts`). One that does not decrypt the key is removed
  before it is asked for again, or, on a reconnect, before it gives up (#812). Each is kept under
  the host its prompt named, a jump's under the jump. A key the SSH agent signs for is never asked
  for, so nothing is kept, and a reconnect signs through the agent as well (§ 3.2, #876).
  Deleting the host drops its cached passphrase; an answer to a jump's outstanding question is
  still delivered to its connection but is not cached if that jump's host row is gone (#910)
- Elevation passwords: kept per host and per client, the one that typed it, and sent to the agent
  in each SPAWN that needs one. How long depends on where it was typed: 5 min when opening an
  elevated terminal (`spawnOnHost`, `session-manager.ts`), 15 min when restarting one
  (`restartChannel`, `channel-lifecycle-manager.ts`). Until then, the same client opens or
  restarts an elevated terminal on that host without being asked. A restart goes by the first
  client attached to the terminal, using what that client typed or asking it; with none attached,
  it asks nobody and uses any unexpired password kept for that host, whichever client typed it. An
  expired one is never removed: it stays in memory until the same client types another for that
  host, the host is deleted (#910), or the hub stops
- Terminal output (hub): up to 256 KB per channel waits in memory, for 1 s at most, before it is
  written to spool.db as a chunk (`output-chunker.ts`, STORAGE.md § 5.1). Nothing else bounds it:
  the hub applies no backpressure, never pausing an agent's stream, and does not check how much a
  WebSocket client has yet to read
- Terminal output (agent): while a hub is connected, about 1 MiB waits for it to read; past that, the agent stops reading that hub's terminals until it drains, and their programs block (#553). While a hub has no connection (daemon), each of its channels keeps its newest 1 MiB, and all of them 16 MiB, oldest dropped (SPEC.md § 3.2)
- Snapshots: kept in cache, limited by GC policy
- A host's environment (#576): asked of its agent over the hub's authenticated connection
  (`ENV_QUERY`, PROTOCOL.md § 3.18) when the settings page shows it, handed to that request's
  answer with `Cache-Control: no-store`, and dropped. The hub never stores it; the page holds it for
  as long as it is on screen. It is what the same authenticated owner could read by typing `env` in
  a terminal on that host. Only the changes a person types are stored, in the profile.
- A host's files (#1201): listed and stat'ed by its agent over the hub's authenticated connection
  (`FILES_LIST`, `FILES_STAT`, PROTOCOL.md § 3.22), agent-wide as `ENV_QUERY`: what the same
  account reads, as over SFTP. The agent reads with its own token: the hub's account, but not
  always its elevation, since a local daemon may serve a hub started at another one (#127); its
  `PERMISSION_DENIED` settles a listing all the same. At most 4 such requests run at a time on an agent, each keeping at
  most 2 answer frames waiting for the connection's writer and its permit until its last frame is
  written: at most 8 frames, each about 1 MiB of names at most, wait in an agent's queues. Owner
  and group names are cached agent-wide for 5 minutes, at most 4,096, the cache emptied when full.
  Neither side logs a path, a name, an owner or a group.

### 4.4 How a protected file is reached

The files are `auth.json`, `runtime.json`, the pinned-key store, the TLS private key and the
generated certificate. What protects them differs by platform, and there is no summary that is
true of both.

**On Unix** no component of the path is resolved by the kernel from a name this process hands it
whole. Every directory is opened relative to the one above it, starting at the filesystem root and
following no link, and the leaf is opened by a fixed name relative to the parent that was just
checked. The checks that decide whether to trust the file read the descriptor it will be read
through. Within one resolved operation no component is re-resolved, so the name cannot come to
mean something else between the check and the read.

A later operation on the same path descends again, and that is where the guarantee currently
stops: a protected file's parent policy and its use can be established by two separate descents,
so an actor with rename rights over an ancestor can replace it — with a different real directory,
not a link — between them. Holding one directory capability across a whole operation would close
it. That actor already has rename rights over the user's own directories, so this is an accepted
residual rather than planned work (#231, #235).

Each ancestor must be readable as well as searchable: the walk opens directories, and no portable
search-only descriptor exists.

**On Windows** a protected file is opened once, with any reparse point left unfollowed, and every
check and read uses that one handle — the leaf-read race is closed, and that is the whole of what
is protected. Directories are held as pathnames, so ancestors are not protected and the leaf is
re-resolved by name whenever it is opened again. Publication, meaning rename, delete and hard
link, is pathname-based and is not protected against concurrent namespace changes. Closing either
needs handle-relative opens through `NtCreateFile`, which this does not use. The residual actor is
a process able to write one of these directories, which a process running as the same user
commonly can: a bounded and accepted risk rather than an absent one.

A handle-based publication was built and removed. Windows offers no write-through equivalent for
it, so it dropped a durability guarantee the pathname form carries, and withholding the
delete-sharing it needs broke both failure cleanup and concurrent replacement. None of that would
have been observable here: no test executes these paths on Windows.

### 4.5 How a native addon is loaded

What must hold is that only the addon the executable was built with runs in the hub. The actor is
another account able to change a file the hub loads; a process running as the same user already has
everything a substituted addon would give it, and root is trusted.

The hub has two native addons, `lasterm_hub_lock.node` and `lasterm_tls_identity.node` (SQLite is
`node:sqlite`, built into its Node, since #893). The single executable does not embed them: they are
installed in the executable's own directory, and loaded from there (#889). When the executable is built, `package-sea-hub.ts` copies
each one there and records its size and SHA-256 in `addons.json`, which the executable embeds. At
startup each addon is opened once, judged on that descriptor, and loaded through it where the system
allows (`installed-addon.ts` in `@lasterm/shared`). One that is missing, or does not match, stops the
start with a message that names the file.

**The directory is the executable's.** Whoever can replace a file in it can replace the executable
itself, and Windows already looks there first for the executable's own libraries. So the install
directory is trusted exactly as far as the executable is, and its chain is not walked. Under
`Program Files\WindowsApps`, where the Store installs the desktop and its hub, no user account can
change anything. A standalone hub unpacked in the user's profile has the profile's ACL: this user,
administrators and SYSTEM, as the extraction cache before it had. Unpacked in a directory other
accounts may write, the executable is as exposed as its addons.

**Everywhere**, the digest read through the descriptor must be the recorded one, and the size too. A
PE file's digest reads the CheckSum and the certificate table's directory entry as zeros, and stops
where the file stood when it was built. Past that point, a file may carry one thing only: an
Authenticode certificate table that ends the file, after at most 7 zero bytes of padding. That is what a
signature added after the build looks like: the Microsoft Store signs the executables of a package it
ingests (#718), and a library it signed is still the one built. Those fields and the table are not
mapped as code, and every other byte is covered. A table anywhere else is refused, as are any other
trailing bytes. An ELF file is hashed whole and must have the recorded size.

**On POSIX** the file must be a regular file reached without following a link (`O_NOFOLLOW`), owned by
this account, root or the executable's owner, and writable by group or others only where the
executable is too, by the same group. That accepts a hub unpacked under a umask of 002, whose
executable is group-writable as well, and refuses an addon nobody else should have been able to
change.

**On Linux** it is then loaded through `/proc/self/fd/N`, so what `dlopen` maps is the file that was
hashed.

**On Windows** the entry is inspected without following a link, then opened, and the handle must
name the same file. No owner or DACL is read: Node reports neither, as for `auth.json` (#200).
`LoadLibrary` takes a name and resolves it again, so the check and the load cannot be made one
operation. The verified handle is held across the load, and while it is open NTFS refuses to rename
any directory above the file. What remains is a change to the install directory's own entries, or a
write to the file, by an account its ACL allows to make it: one that could replace the executable.

**What earlier versions left.** Before #889 and #893 the single executable embedded its addons, the
hub lock, the TLS identity and better-sqlite3, and extracted them at every start to
`addons/<version>/<platform>-<arch>` under the cache directory, or under `$XDG_RUNTIME_DIR/lasterm`
when that cache was refused. Nothing removed a version's directory. A start of the single executable,
once it holds the hub lock, removes them (`retired-addon-cache.ts`): only a regular file named after
one of those addons or one of their temporaries, in a directory reached without a link, owned by this
account on POSIX, whose name is a version and then a platform. Directories go only when empty, up to
`addons`; the root above stays, since under `XDG_RUNTIME_DIR` it also holds the local agent's socket.
A file another process has loaded, an earlier hub still running on Windows, is left for a later
start.

## 5. Input Validation

### 5.1 Protocol Messages

All incoming messages (from agent or UI) must be validated:

| Field | Validation |
|-------|-----------|
| `type` | Must be a known message type string |
| `channel_id` | Must be a valid ULID, must exist in session |
| `host_id` | Must be a valid ULID, must exist |
| `data` (Uint8Array) | Max 1 MB per message |
| `cols`, `rows` | Positive integers, 1 ≤ cols ≤ 500, 1 ≤ rows ≤ 200 |
| `shell` | An absolute path (`/` or a drive letter), at most 4096 chars: no null bytes, no shell metacharacters, no `..` (`validateShell`) |
| `cwd` | Non-empty string, no null bytes |
| `env` | Object with string keys/values, max 100 entries |
| Agent frame size | Max 10 MB total |
| UI message size, fragments put together | Max 4 KiB before AUTH succeeds, 100 MiB after; a connection still unauthenticated after a read that brings it over 64 KiB is dropped (PROTOCOL.md § 4.1) |

### 5.2 REST API

| Field | Validation |
|-------|-----------|
| Host label | 1-64 chars, alphanumeric + dash/underscore |
| SSH host | Valid hostname or IP, no shell metacharacters |
| SSH port | 1-65535 |
| Config TOML | Parse-validated before saving |
| Pairing code | Exactly 8 digits |

### 5.3 SQL Injection Prevention

- Use parameterized queries exclusively (`prepare().run()` through `storage/sqlite.ts`, which
  refuses a statement given fewer parameters than it has rather than bind NULL)
- Never interpolate user input into SQL strings
- JSON columns: validate JSON structure before storing

## 6. Rate Limiting

| Endpoint / Action | Limit | Window |
|-------------------|-------|--------|
| POST /api/pair/verify | 10 attempts per address, and 10 for the whole remote access, whichever device makes them | 1 minute |
| POST /api/pair | 3 active codes, whichever listener asked | — |
| Connections through the remote access | 256 at once | — |
| BELL relayed to clients | 10 per channel | 1 second |
| NOTIFICATION relayed to clients | 5 per channel | 1 second |

Nothing limits failed WebSocket AUTHs or SPAWN requests. An earlier draft of this table listed a
30 s cooldown after 5 failed AUTHs and 20 SPAWNs per host per minute; neither was built. A token is
64 hex characters, which no rate of guessing reaches, and every failure is recorded (§ 7.1).

## 7. Logging & Audit

### 7.1 Security Events (always logged at INFO)

**Where.** Every hub writes these events to `logs/hub.jsonl` in its state directory —
`%LOCALAPPDATA%\lasterm\logs\hub.jsonl` on Windows, `~/.local/state/lasterm/logs/hub.jsonl` on
Linux — whichever entry point started it, `lasterm start` included, which is what the desktop runs.
They are written whatever `[logging] level` says; `[logging] output` still chooses between that file
and stderr (SPEC.md § 6.2). In a hub started by `lasterm start` they are the only entries in the file.

The file rotates at 10 MB into `hub.jsonl.old`, so it holds the recent past rather than a history.
Anything able to reach the port can produce failures faster than they are read and push older
entries out. Keeping them longer, exporting them or forwarding them elsewhere is an organisational
feature, outside this repository (§ 9).

**Shape.** One JSON line per event: `ts`, `lvl` (`info`), `msg` (`security: …`), `event`, then the
fields below. `clientId` is the id a WebSocket connection receives in `AUTH_OK`, so the same value
names that client in a later `write_lock.force`. `tokenId` is the credential's row: `primary` for
`auth.json`'s token, or the id a pairing gave the token it issued.

| Event | `event` | Fields | Recorded when |
|-------|---------|--------|---------------|
| Hub start | `hub.start` | `bindAddress`, `port`, `permissionsCheck` (`passed`; `not_checked_on_windows`, § 2.2) | The runtime record is published and the hub is serving |
| Auth success | `auth.success` | `via` (`ws`, `rest`), `sourceIp`, `tokenId`, `clientId` (WebSocket) | Every accepted WebSocket AUTH. On REST, the first accepted request of each credential from each address in a hub run: every request carries the bearer, and recording each would bury the rest |
| Auth failure | `auth.failure` | `via` (`ws`, `rest`, `pair`), `sourceIp`, `reason`, `clientId` (WebSocket), `tokenStatus` (with `invalid_token`) | REST: `missing_header`, `malformed_header`, `invalid_token`. WebSocket: `auth_timeout`, `not_auth_first`, `message_too_large`, `invalid_token`, `database_unavailable`, `token_no_longer_valid`. Pairing verification: `rate_limited`, `invalid_format`, `unknown_code`, `code_used`, `code_expired`. `invalid_token` is refused the same way whatever its cause, and `tokenStatus` says which: `unknown` (no credential has that value), `revoked`, `swept` (by a restart) or `expired`. A revoked or swept token still being offered is a device that kept a credential it was meant to lose. `token_no_longer_valid` is a WebSocket the hub had accepted and then closed because its token stopped validating, on its next frame or at once when the token was revoked; `tokenStatus` says why, and `clientId` matches the `auth.success` that opened it. `database_unavailable` is a WebSocket on a hub built with no token store at all, where REST accepts the primary token alone and refuses anything else as `invalid_token`; a store that exists but cannot be read is not an authentication failure (below) |
| Pairing code generated | `pairing.generated` | `pairingId`, `expiresAt`, `sourceIp` of the request | `POST /api/pair` issues a code |
| Pairing code verified | `pairing.verified` | `pairingId`, `tokenId` of the token issued, `sourceIp` | `POST /api/pair/verify` redeems a code |
| SSH connect | `ssh.connect` | `hostId`, `hostLabel`, `authMethod` (`agent`, `key`, `password`), `signer` (key auth only: `agent`, the SSH agent held the key and signed; `file`, the key file did, § 3.2) | A host session takes up an authenticated connection: its first connect and every reconnect. A Test connection is not recorded |
| SSH disconnect | `ssh.disconnect` | `hostId`, `reason` (`closed_by_hub`; `connection_lost`, ended by the network, the server, the remote agent, or a host that stopped answering its keepalives, SPEC.md § 5.5) | That connection ends |
| Write-lock force | `write_lock.force` | `channelId`, `byClientId`, `fromClientId` | A force takes the lock from another client. Forcing a free lock, or one already held, takes nothing and is not recorded |
| Token rotated | `token.rotate` | `tokenId` (`primary`) | The hub starts with a token in `auth.json` other than the one it last recorded: the replacement of § 2.1, or a substitution nobody asked for |
| Token revocation | `token.revoke` | `tokenId` (the id the request named: `primary`, a pairing's ULID, `<withheld>` for anything else), `byTokenId` (the credential the request authenticated with, as the REST auth hook validated it: `primary` or a pairing's ULID, held to the same shapes; never the token. Every local client connects from 127.0.0.1, so `sourceIp` alone does not tell them apart), `sourceIp`, `outcome` (`revoked`; `not_found`, no such token or already revoked; `not_revocable`, the primary token) | An authenticated `DELETE /api/auth/tokens/:id` is answered: 200, 404 or 409 (§ 2.1). It comes before the `auth.failure` (`token_no_longer_valid`) of each socket the revocation closes |
| Token disconnection | `token.disconnect` | `tokenId`, `byTokenId`, `sourceIp`, as for `token.revoke`; `outcome` (`disconnected`, whether or not the token had an open WebSocket; `not_found`, no such token or already revoked; `not_allowed`, the desktop application asked for through the remote access) | An authenticated `POST /api/auth/tokens/:id/disconnect` is answered: 200, 403 or 404 (§ 2.1). The sockets it closes record no `auth.failure`: no credential was refused |

Fastify's request log keeps its own auth lines on stdout (WARN on a failure, INFO on a WebSocket
acceptance), which the desktop captures into `hub.log`. They are diagnostics beside this record,
not part of it. A routine request leaves no line there at INFO, only a request the hub failed
does (ERROR, or WARN for a 5xx a route chose), and the desktop moves `hub.log` to `hub.log.old` at
10 MB, replacing the one before (#512). `lasterm start --daemon` keeps the same output in
`hub-daemon.log` in the state directory, and the hub moves its content to `hub-daemon.log.old` at
the same size (#525).

**A token store that cannot be read is not recorded here.** While `meta.db` is closed, corrupt or
locked, every credential but the primary token is refused (503 on REST and the agent routes, a
`1013` close on the WebSocket) without being judged. The primary token is accepted on REST and the
agent routes; the WebSocket closes with `1013` for it too. Nobody failed to authenticate, and one
`auth.failure` per refused request would read as a burst of failures from every client, the
pattern a brute-force alert looks for. The outage goes to the diagnostic log instead, once: ERROR
when the store first fails to answer, WARN when it answers again, with the number of credentials
refused meanwhile, zero when only the primary token was presented on REST. The same holds for an
open WebSocket closed because the store stopped answering. A store that can be read but not
written accepts credentials and fails to record their use; that is a WARN once, and another when a
use is recorded again, with the number that were not.

### 7.2 What is NOT logged

- Auth tokens (never in logs)
- The hub key (never in logs, nor quoted by an error about its file; § 3.6)
- SSH passwords (never in logs)
- SSH key passphrases, nor their length (never in logs — only whether one was given, cached or
  cancelled; #644)
- Terminal output content (never in logs — goes to spool.db only)
- Pairing codes (never in logs — only expiry time)
- Asset tokens, download tickets, and every other query value (#511)
- Environment variables, names and values, at any level, in the hub and in the agent (#576): the
  agent logs the mode and how many variables a SPAWN sets or removes, never which
- Typing: no line per INPUT or PASTE message between the hub and an agent, nor its size, at any level.
  The hub says once that a full queue to an agent drops messages, until it has emptied
- The folder of a terminal's program: its file name only. In the agent, of a failed start, the error
  code only, not the system's text

A request URL reaches a line only through the request serializer of
`packages/hub/src/logging/request-log.ts`, which keeps its path and the names of its query
parameters, and writes `[redacted]` for each value. Fastify also composes a few messages around the
raw URL itself, so every line of that logger then passes a last filter that redacts the values of the
URL parameters `asset_token` and `ticket`. Request headers are never logged: the one error that carries them, Node's report of a
request it could not parse, is logged without the raw bytes it holds.

Detailed logging, the hub's and an agent's (STORAGE.md § 12.2 and § 12.3), adds to this list a
terminal's arguments, working directory, title and notifications, and the reason a connection failed,
of which the hub writes a category. This holds by construction, in
`crates/lasterm-agent/src/detail.rs` and `packages/hub/src/logging/detail-values.ts`: a field takes a
number, a word written in the program's own code, or a text through a function that reduces it (an id with
the shape of a ULID, a file name, one of the known error codes), and nothing else compiles. Free text the other side sent, such
as an ERROR's, is written as a known code or as `other`. A hub that can turn it on already owns
terminals of that agent's account.

**Who can download logs (#1339).** Any client that authenticates, for any machine of the hub
(PROTOCOL.md § 6, "The logs of a machine"). They tell when machines were used and by which programs,
and the hub's own name its hosts and paired devices; they hold none of what is listed above. A remote
host's archive holds nothing the hub recorded about another machine. The hub runs the program at
the path it deployed or started its agent from on that host, or one whose hash it keeps, and takes from its output only an
agent's log file names, each once. What a host prints on a failure reaches neither an answer nor a
log.

For the events of § 7.1 this holds by construction, in `packages/hub/src/logging/security-log.ts`.
Each event is a method whose parameter names every field it can carry, and the record is built from
those names alone: the compiler refuses another field, and one passed on an object it did not see is
never read. No field is free text except a host's label, which the person chose. Every other value
must have the shape of what it names — a ULID, an IP address, an ISO 8601 time, a port, one of a
closed list — or it is written as `<withheld>`; a token (64 hex characters) or a pairing code (8
digits) has none of those shapes.

## 8. Security Recommendations for Users

Neither the first-run output nor `lasterm --help` prints these notes today. They are what a user
should know:

```
Security notes:
  • Hub listens on 127.0.0.1 only; the remote access, off by default, takes what a private
    network or a proxy of this computer sends it
  • A paired device can do everything you can do in a terminal on this computer
  • Trust a device only if it is yours, and if nobody else has an account on this computer
  • Take the port out of the proxy while the remote access is off
  • Use ssh-agent for key management (recommended over key files)
  • auth.json must be readable only by you (chmod 600)
  • Do not share your auth token — use 'lasterm pair' for another browser or device
  • Terminal output is stored locally in the state dir (see SPEC.md § 7 for platform paths)
  • Stored data is not encrypted at rest (SQLCipher is a P2 idea, not a feature)
```

## 9. Future Security Enhancements (post-MVP)

| Feature | Priority | Description |
|---------|----------|-------------|
| SQLCipher | P2 | Encrypt meta.db and spool.db at rest |
| OS keychain | P1 | Store auth token in OS keychain (keytar) |
| A listener the network reaches directly | P2 | With its own HTTPS, for devices without a private network or a proxy (#96) |
| mTLS | P2 | Mutual TLS for hub ↔ remote |

Features only organisations need are not planned in this repository: single sign-on (OIDC, SAML),
a control plane over several hubs, audit retention, compliance exports and forwarding to a SIEM.
They may come later as separate products that talk to the hub through its public API (#81; README,
*The project model*).
