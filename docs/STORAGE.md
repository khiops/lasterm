# lasterm — Storage Specification

> Version: 0.1.0 (MVP)
> Status: draft
> Last updated: 2026-11-07

## 1. Overview

Two SQLite databases, both in WAL mode:

| Database | Path | Purpose | Size profile |
|----------|------|---------|-------------|
| **meta.db** | `<state dir>/meta.db` | Config + relational data | Small (KB–MB) |
| **spool.db** | `<state dir>/spool.db` | Output chunks + snapshots | Large (MB–GB) |

Both live in the hub's state directory, the one it locks: on Linux `$XDG_STATE_HOME/lasterm/` (by default `~/.local/state/lasterm/`), on Windows `%LOCALAPPDATA%\lasterm\`.

**Why 2 databases:**
- VACUUM spool without blocking meta reads
- Backup meta alone = tiny (all config, no output)
- Different GC policies (meta: keep forever, spool: age out)
- Different write patterns (meta: rare, spool: continuous heavy writes)

## 2. SQLite Configuration

Applied at connection open for both databases:

```sql
PRAGMA journal_mode = WAL;           -- Write-ahead logging
PRAGMA synchronous = NORMAL;         -- Safe with WAL (fsync on checkpoint, not every commit)
PRAGMA foreign_keys = ON;            -- Enforce referential integrity
PRAGMA busy_timeout = 5000;          -- Wait 5s on lock contention before SQLITE_BUSY
PRAGMA cache_size = -8000;           -- 8MB page cache (negative = KB)
```

meta.db keeps `wal_autocheckpoint = 1000` (about 4 MB).

Additional for spool.db (write-heavy):

```sql
PRAGMA auto_vacuum = INCREMENTAL;    -- Free pages without full VACUUM
PRAGMA wal_autocheckpoint = 65536;   -- Threshold for a checkpoint on a commit
PRAGMA journal_size_limit = 8388608; -- Truncate a rewound WAL to 8 MiB
```

A worker thread opens its own connection to the file-backed spool after both databases'
migrations succeed (#786). It runs `wal_checkpoint(PASSIVE)`, pausing 1,000 ms before each
checkpoint: starts are one pause plus the previous checkpoint's duration apart. With nothing
to copy a PASSIVE checkpoint does no sync. No worker starts for `:memory:`, whose threshold
stays 2000. A failed worker restores 2000 on the hub's connection and writes one `[storage]`
line to stderr, without a path; it is not restarted. After a fallback, the first commit past
2000 frames checkpoints whatever the WAL holds on the hub's thread, in one stall. After a crash
or an unclosed exit, the next start reads the whole WAL to recover it before the hub serves
anything. Either can be about the 65,536-frame threshold, or more, since that threshold is not
a hard bound (below).

The 65,536-frame threshold (about 257.5 MiB with 4 KiB pages) is **not a hard WAL bound**:
the automatic checkpoint is PASSIVE too, and does nothing while the worker holds the checkpoint
lock; one transaction can also pass it. Commits still write the WAL and sync its new header at
a rewind; a rewind also truncates a WAL past 8 MiB. `DatabaseManager.close()` returns one shared
promise, waits for the worker's exit, then attempts a TRUNCATE checkpoint and close on both
databases in one synchronous stretch, the second even when the first checkpoint fails, so no
callback runs with one database closed and the other open. It rethrows the first error after
both closes are attempted. Shutdown's
existing timeout and a failed start's `STARTUP_UNWIND_TIMEOUT_MS` (10 seconds, after a separate
wait of the same length for the server) bound only the asynchronous waits, including the wait
for the worker. A checkpoint already running is not interrupted at the bound: this applies
to the worker's last checkpoint and the final synchronous TRUNCATE on the hub's thread.
Timers cannot run during synchronous checkpoints or closes, so a late close can still end in
exit 0 without a timeout warning. If shutdown's timeout fires, the hub requests exit 1;
`process.exit` waits for a running worker checkpoint to return, so the process can outlive the
bound. The failed-start unwind rethrows the original error after its wait. When logging is on
(the `main.ts` entry), an expired failed-start database wait writes a warning to `hub.jsonl`.
Databases left unclosed rely on WAL recovery at the next start.

**File permissions:** on Unix, `meta.db`, `spool.db` and their `-wal` and `-shm` files are 0600
(owner read/write only), held to that each time the hub opens them (#536):

- A database file that does not exist yet is created 0600 before SQLite opens it. Left to
  SQLite, it would get 0644 under the usual umask of 022.
- An existing database file is set to 0600, and so is a `-wal` or `-shm` file an earlier run
  left behind: a database an earlier version created, or one copied in, has whatever mode the
  umask gave it.
- The `-wal` and `-shm` files SQLite creates from then on take the database file's mode, which
  SQLite copies to them on Unix. A spec reads all six modes back after a first write.
- A database file another account owns, or one that is not a regular file, stops the hub,
  naming it.

The state directory holding them is 0700, checked at every start as soon as the hub holds its
lock, before a log or a database is opened in it: tightened when this account owns it, refused
when another account does (SECURITY.md § 2.2, item 3).

On Windows no mode is set or checked. The files, like the state directory, rely on the
profile's default ACL, as `auth.json` does (SECURITY.md § 2.1, #200).

**The binding: `node:sqlite` (#893).** The hub opens both databases with `node:sqlite`, which is
compiled into Node itself. The single executable embeds no SQLite addon and extracts none, and
nothing is downloaded or built at install. The Node `.nvmrc` pins, 26.13.1, carries SQLite 3.54.1.

- **The DAL's adapter:** `packages/hub/src/storage/sqlite.ts` gives the DAL the calls it uses,
  and keeps the rules the DAL was written for, better-sqlite3's until #893:
  - a parameter left out throws, where `node:sqlite` would bind NULL in its place, silently;
  - `undefined` binds NULL, and booleans and other objects are refused;
  - a row is a plain object, and a BLOB a Buffer;
  - an SQLite error names its result code in `code` (`SQLITE_CONSTRAINT_UNIQUE`).
  The one exception is `storage/spool-checkpointer.ts`'s CommonJS worker source: it requires
  `node:sqlite` only to open a connection, set synchronous NORMAL, run PASSIVE checkpoints
  and close. Update that source too when Node's SQLite API changes.
- **A release candidate.** `node:sqlite` is at Stability 1.2 and still changes between minor
  versions: booleans bind since 24.21, `undefined` binds NULL from 26.10, and 26.11 adds
  `Database` and `Statement` as new names for `DatabaseSync` and `StatementSync`, which stay (the
  hub keeps the old names until `@types/node` declares the new ones). The hub runs one exact
  Node, so a change arrives with a bump. `packages/hub/src/storage/sqlite.spec.ts` pins each
  behaviour the adapter relies on or works around, and says what to change when one moves. **Before bumping Node, run that spec first.**
- **Its defaults are not these.** Left alone, `node:sqlite` waits for no lock, keeps a 2 MB cache
  and syncs every commit in WAL mode (`synchronous = FULL`). So every pragma above is set
  explicitly, and the open-databases cases read them back from a file.
- **The same files.** better-sqlite3 and `node:sqlite` are both SQLite, on the same default VFS. A
  profile an earlier hub wrote opens unchanged, a WAL a crash left behind included, and an earlier
  hub opens what this one writes. A spec checked both ways while both libraries were in the
  repository (#898), each in its own process: two copies of SQLite in one process must never open
  the same file, since on POSIX closing one copy's descriptor drops the other's locks.
- An integer past 2^53 throws on read rather than being rounded. Nothing the hub stores comes near:
  rowids, byte sizes, times in milliseconds.

## 3. Schema — meta.db

### 3.1 hosts

```sql
CREATE TABLE hosts (
  id          TEXT PRIMARY KEY,                          -- ULID
  type        TEXT NOT NULL CHECK(type IN ('local', 'ssh')),
  label       TEXT NOT NULL UNIQUE,
  ssh_host    TEXT,                                      -- user@hostname or IP
  ssh_port    INTEGER DEFAULT 22,
  ssh_auth    TEXT CHECK(ssh_auth IN ('agent', 'key', 'password')),
  ssh_key_path TEXT,                                     -- path to private key (if auth=key)
  icon_type   TEXT NOT NULL DEFAULT 'auto'
              CHECK(icon_type IN ('auto', 'emoji', 'image')),
  icon_value  TEXT,                                      -- emoji char or image path
  color       TEXT,                                      -- hex color (#rrggbb), null = auto
  profile_json TEXT,                                     -- JSON: layer 3 theme/config overrides
  trust_remote_hints TEXT NOT NULL DEFAULT 'apply'
              CHECK(trust_remote_hints IN ('apply', 'ask', 'ignore')),
  default_shell TEXT,                                    -- unused since #802: the default is a profile
  default_cwd   TEXT,
  created_at  TEXT NOT NULL,                             -- ISO 8601
  updated_at  TEXT NOT NULL,
  sort_order INTEGER DEFAULT 0,                          -- order within its group; ties by creation
  ssh_config_host TEXT DEFAULT NULL,                     -- the ~/.ssh/config alias it came from
  ssh_user TEXT DEFAULT NULL,
  host_group_id TEXT REFERENCES host_groups(id) ON DELETE SET NULL,
  discovered_shells TEXT,                                -- JSON: the shells its agent reported
  discovered_shells_at TEXT,
  elevation_method TEXT
    CHECK(elevation_method IS NULL OR elevation_method IN ('sudo','doas','pkexec','gsudo','custom')),
  custom_command TEXT,                                   -- with elevation_method = 'custom'
  os TEXT CHECK(os IS NULL OR os IN ('linux', 'darwin', 'windows')),
  arch TEXT CHECK(arch IS NULL OR arch IN ('x64', 'arm64')),
  ssh_fingerprint TEXT,                                  -- pinned host key, SHA256:<base64 unpadded>
  agent_sha256 TEXT DEFAULT NULL,                        -- pinned SHA-256 of its agent binary
  ssh_proxy_host_id TEXT REFERENCES hosts(id) ON DELETE SET NULL,  -- a jump this hub knows
  ssh_proxy_spec TEXT,                                   -- or a jump as user@host:port
  ssh_proxy_fingerprint TEXT,                            -- that spec jump's pinned key, or a saved jump's on another port than its own
  ssh_proxy_user TEXT,                                   -- with ssh_proxy_host_id: the user the jump is reached as; NULL follows the host (029, #1047)
  ssh_proxy_port INTEGER,                                -- with ssh_proxy_host_id: the port it is reached on; NULL follows the host (029, #1047)
  ssh_remote_daemon INTEGER,                             -- NULL follows [ssh] remote_daemon (#79)
  connect_timeout_seconds INTEGER,                       -- 20-120 s per connection wait; NULL: ssh_config ConnectTimeout >= 20 s, else the hub's limits (#1034)
  discovered_default_shell TEXT                          -- the default shell its agent reported (023)
);
```

The columns keep the order the migrations before the baseline added them in (§ 9.3), which is
why `created_at` is not last, and the ones after it add theirs at the end (§ 9.4).

### 3.2 channel_groups

```sql
CREATE TABLE channel_groups (
  id         TEXT PRIMARY KEY,                           -- ULID
  host_id    TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  collapsed  INTEGER NOT NULL DEFAULT 0,                 -- boolean (0/1)
  created_at TEXT NOT NULL
);

CREATE INDEX idx_groups_host ON channel_groups(host_id, sort_order);
```

### 3.3 sessions

```sql
CREATE TABLE sessions (
  id         TEXT PRIMARY KEY,                           -- ULID
  host_id    TEXT NOT NULL REFERENCES hosts(id),
  status     TEXT NOT NULL DEFAULT 'starting'
             CHECK(status IN ('starting', 'active', 'detached',
                              'disconnected', 'closed')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_sessions_host   ON sessions(host_id);
CREATE INDEX idx_sessions_status ON sessions(status);
```

A session row lasts as long as the hub holds that session. After that, the next hub start
deletes it, unless a channel row names it: a dead terminal's host is found through its session.
Each hub start sweeps the table once it has restored the terminals still running (#911): every
session the hub does not hold is closed, then every closed session no channel names is deleted.
`GET /api/sessions` lists the sessions that are not closed; `?all=true` lists every row.

### 3.4 channels

```sql
CREATE TABLE channels (
  id          TEXT PRIMARY KEY,                          -- ULID
  session_id  TEXT NOT NULL REFERENCES sessions(id),
  group_id    TEXT REFERENCES channel_groups(id) ON DELETE SET NULL,
  title       TEXT,                                      -- user-editable display name
  shell       TEXT NOT NULL,                             -- '' when none of its own: the agent's default (#583)
  cwd         TEXT,
  env_json    TEXT,                                      -- JSON: Record<string,string>, max 100 entries, nullable
  cols        INTEGER NOT NULL DEFAULT 80,
  rows        INTEGER NOT NULL DEFAULT 24,
  status      TEXT NOT NULL DEFAULT 'born'
              CHECK(status IN ('born', 'live', 'orphan', 'dead')),
  exit_code   INTEGER,                                   -- set when DEAD; cleared when it runs again (#932)
  end_reason  TEXT,                                      -- 'killed' | 'stopped' when the hub ended it; NULL otherwise (#592)
  end_id      TEXT,                                      -- ULID naming this end; NULL while it runs (#932)
  profile_json TEXT,                                     -- JSON: layer 4 overrides
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

CREATE INDEX idx_channels_session ON channels(session_id);
CREATE INDEX idx_channels_status  ON channels(status);
CREATE INDEX idx_channels_group   ON channels(group_id);
```

`end_reason` says why a dead terminal ended, when the hub ended it itself (#580):

- `'killed'`: that terminal, or its session, was stopped on purpose: a kill (`DELETE
  /api/channels/:id` on a live one) or its session closed (`DELETE /api/sessions/:id`). A pane
  that finds such a terminal ended, at a reload or the next launch, keeps asking rather than
  follow "When a terminal ends".
- `'stopped'`: it ended with its agent, replaced, or with the hub, quitting. Nobody aimed at
  it, and found later it follows the setting as a terminal that exited by itself does (#592).

It is written with the `dead` status by the one statement that records a channel's status, and
cleared there by any other status, and when a terminal is brought back under its own id: an end
has a reason only until the terminal runs again. A `dead` told again without one keeps the
reason already there; one given replaces it. It is NULL for a terminal that ended by itself or
that the hub found gone, and for every terminal that had ended before the column existed: why
those ended was never recorded. A value the hub does not know is read as none. The
channel list carries it as `end_reason`, and STATE_SYNC names every dead channel `'killed'`
(PROTOCOL.md § 4.6).

`end_id` names one end of the terminal (#932). The same statement gives it a new ULID when it
writes `dead` over a row that was not dead, keeps it when the end is told again, and clears it
with any other status; bringing the terminal back under its own id clears it too. `exit_code`
is cleared the same way, by any status but `dead`: a terminal running again has no exit code,
whether a revive or a restart that writes `live` brought it back. A row a hub before #932 restarted keeps the earlier run's code until its next status write. The hub sends `end_id` with
the end (CHANNEL_STATE `dead`) and with the refusal of an attach on the ended terminal
(CHANNEL_DEAD), so a window can tell an end it showed from a newer one (PROTOCOL.md § 4.2,
§ 4.7). It is NULL for every end recorded before the column existed, and `markAllChannelsDead`,
which nothing in the hub calls, writes none. A hub without end ids that restarts and ends a
terminal leaves the earlier end's id in the row, which a hub with them then sends again.

### 3.5 Tab layouts

No table holds them: a tab's layout is kept in the browser's `localStorage` (SPEC.md § 3.4).

### 3.6 cache_index

```sql
CREATE TABLE cache_index (
  channel_id             TEXT PRIMARY KEY REFERENCES channels(id),
  last_snapshot_chunk_id TEXT,                            -- FK to spool.chunks.id
  last_seq               INTEGER NOT NULL DEFAULT 0,     -- last OUTPUT seq cached
  last_seen_at           TEXT NOT NULL                    -- ISO 8601
);
```

### 3.7 pairing_codes

```sql
CREATE TABLE pairing_codes (
  id         TEXT PRIMARY KEY,                           -- ULID
  code_hash  TEXT NOT NULL UNIQUE,                       -- HMAC-SHA-256 (hex) of the 8-digit code
  created_at TEXT NOT NULL,                              -- ISO 8601
  expires_at TEXT NOT NULL,                              -- ISO 8601 (60s from creation)
  used       INTEGER NOT NULL DEFAULT 0,                 -- boolean
  used_at    TEXT,                                       -- ISO 8601, set when redeemed
  used_by_ip TEXT                                        -- IP of the client that redeemed
);
```

The code itself is never stored. `code_hash` is keyed with 32 random bytes the hub draws at each
start and holds only in memory (SECURITY.md § 2.3), and verification looks a code up by its hash
under the running hub's key, through the index `UNIQUE` gives the column. A code an earlier run
issued can never match again, so the hub deletes the unredeemed ones as it starts. The code was
stored in plain text until #521.

### 3.8 Schema version

```sql
CREATE TABLE schema_version (
  version    INTEGER NOT NULL,
  applied_at TEXT NOT NULL
);

-- The baseline's version (§ 9.3)
INSERT INTO schema_version VALUES (21, datetime('now'));
```

### 3.9 transfers and transfer_items (#860)

Uploads to a terminal's host (PROTOCOL.md § 4.19), kept so that a hub restart, a crash or an
update loses none. Added by `026-transfers.sql`.

```sql
CREATE TABLE transfers (
  id          TEXT PRIMARY KEY,                                   -- ULID
  host_id     TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  channel_id  TEXT NOT NULL,           -- the terminal it started from; no reference: it outlives it
  token_id    TEXT,                    -- the paired device that holds the bytes; NULL without auth
  dest_dir    TEXT NOT NULL,           -- normalised for the host
  path_style  TEXT NOT NULL,           -- 'posix' | 'windows'
  direction   TEXT NOT NULL DEFAULT 'upload',                     -- 'upload' alone
  state       TEXT NOT NULL,           -- 'running' | 'interrupted' | 'done' | 'discarded'
  on_conflict TEXT NOT NULL,           -- 'ask' | 'replace' | 'keep_both' | 'skip'
  verify      INTEGER NOT NULL DEFAULT 0,  -- SHA-256 over SSH commands (transfer_verify)
  signature   TEXT NOT NULL,           -- the tree's, as it was dropped
  reason      TEXT,                    -- why the last resume did not reach the host
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL            -- the last change of its state or reason
);
CREATE INDEX idx_transfers_host ON transfers(host_id, state);

CREATE TABLE transfer_items (
  transfer_id   TEXT NOT NULL REFERENCES transfers(id) ON DELETE CASCADE,
  id            INTEGER NOT NULL,      -- its index in TRANSFER_START's items, its item_id
  parent_id     INTEGER,               -- the folder it is in; NULL at the top
  rel_path      TEXT NOT NULL,
  kind          TEXT NOT NULL,         -- 'file' | 'dir'
  size          INTEGER NOT NULL DEFAULT 0,
  mtime         INTEGER,               -- milliseconds since the epoch
  state         TEXT NOT NULL,         -- as TRANSFER_PROGRESS says it
  acked_offset  INTEGER NOT NULL DEFAULT 0,  -- the contiguous prefix the host acknowledged
  temp_path     TEXT,                  -- its temporary on the host, while it is not placed
  temp_whole    INTEGER NOT NULL DEFAULT 0,  -- every byte there and checked: only placing is left
  direct        INTEGER NOT NULL DEFAULT 0,  -- written under its own name (an SFTP rename that replaces)
  final_name    TEXT,                  -- the name Keep both gave it
  resolution    TEXT,                  -- a conflict's answer
  outcome       TEXT,
  verification  TEXT,
  existing_json TEXT,                  -- what had its name, for a conflict
  type_clash    INTEGER NOT NULL DEFAULT 0,
  late          INTEGER NOT NULL DEFAULT 0,
  error_code    TEXT,
  reason        TEXT,
  updated_at    TEXT NOT NULL,
  PRIMARY KEY (transfer_id, id)
);
CREATE INDEX idx_transfer_items_state ON transfer_items(transfer_id, state);
```

- **What is written, and when.** An upload's rows are written once it is accepted. A state change
  (and what changes with it: a temporary's path, an outcome, a reason) is written at once, with
  whatever else changed in the same turn, in one transaction. `acked_offset` is written once 8 MiB
  more are acknowledged, or within 2 s, and all of it when the hub stops: the quit writes it before
  the agents stop. It is the **contiguous** prefix the host acknowledged, never a temporary's size:
  with several SFTP writes in flight a later one can land first. After a crash the host can hold
  more than it says (a resume cuts the temporary back) or, over SSH commands, less (the file
  starts again).
- **After a restart** every upload `running` is `interrupted`, and each file `sending` or
  `verifying` too, its temporary and `acked_offset` kept. A record whose upload was `done` is
  deleted then: nothing of it is left to resume.
- **A file's `size` and `mtime`** change once, when a resume sends a file that changed since on
  the sending device again from its first byte, as it is now (PROTOCOL.md § 4.19, #837); every
  other column but the item's place in its tree changes with its state. `signature` keeps the tree
  as it was dropped; a hub that restarts compares a new drop with the files' rows, not with it.
- **Gone** when every file is placed or skipped (10 minutes after, with the upload in memory), when
  it is discarded and its temporaries removed, and with its host.
- **`discarded`** marks a record whose temporaries wait for the next connection to its host:
  Discard and the 7-day expiry (counted from `updated_at`) remove them by `temp_path`, then delete
  the record.
- No column has a CHECK: the states and kinds are the hub's to read, and a later one is added
  without rebuilding a table (§ 9.1). Paths and names are stored as a terminal's directory and title
  are, and never logged.

### 3.10 SSH port rules (#1265)

`ssh_port_rules` stores a stable rule ID, its saved SSH host ID, the local
port, remote address and port, and enabled state. The partial unique index on
enabled local ports reserves a port across hosts while its rule is enabled.
Disabled rules remain editable without reserving the port. Rules belong to the
original host and are absent from its duplicate.

`ssh_port_authority` stores the authorized effective SSH endpoint, account and
bastion route for the host. A fresh explicit Connect or Reconnect can replace the
authority after SSH succeeds. Keeping it even when a host has no rules makes
recreating a rule consistent with the previously authorized route. The host
foreign keys cascade both tables on deletion. A schema trigger disables saved
rules if their host becomes Local, including when a hub from before #1265
performs the edit. Listener state, streams, and test results live in memory.

### 3.11 Detailed logging (#1339)

`log_detail_machines` holds, for each machine that was ever switched, `local` or a remote host's id:
`ends_at`, when its detailed logging ends; `ended_at`, when it last ended by itself; and `excepted`, 1
when it stays off although `config.toml` asks for detail (SPEC.md § 6.2). Times are milliseconds since
1970. A machine without a row is off. Two triggers delete the row of a host that is deleted, or that
becomes a local one, whichever hub does it.

### 3.12 auth_tokens

```sql
CREATE TABLE auth_tokens (
  id           TEXT PRIMARY KEY,                         -- ULID; 'primary' for auth.json's token
  token_hash   TEXT NOT NULL UNIQUE,                     -- SHA-256; the token itself is never stored
  label        TEXT NOT NULL DEFAULT '',
  created_at   TEXT NOT NULL,
  expires_at   TEXT,                                     -- NULL = never expires
  revoked_at   TEXT,                                     -- removed by someone
  last_used_at TEXT,
  swept_at     TEXT,                                     -- ended by a start of the hub
  trusted      INTEGER NOT NULL DEFAULT 0                -- "Trust this device" ticked at its pairing (#96)
               CHECK (trusted IN (0, 1))
);

CREATE INDEX idx_auth_tokens_hash ON auth_tokens(token_hash);
```

Before the hub listens, each start sets `swept_at` on every row that has none, but for `primary` and
the trusted ones. When `auth.json` holds another token than the one recorded, the trusted ones are
swept too (SECURITY.md § 2.1). A hub from before this column sweeps them at any start.

## 4. Schema — spool.db

### 4.1 chunks

```sql
CREATE TABLE chunks (
  id                TEXT PRIMARY KEY,                    -- ULID
  channel_id        TEXT NOT NULL,                       -- references meta.channels.id (no FK cross-db)
  seq               INTEGER NOT NULL,                    -- per-channel sequence number
  ts                TEXT NOT NULL,                       -- ISO 8601
  kind              TEXT NOT NULL
                    CHECK(kind IN ('output', 'snapshot', 'resize')),
  codec             TEXT NOT NULL DEFAULT 'raw'
                    CHECK(codec IN ('raw', 'zstd')),
  data_blob         BLOB NOT NULL,
  uncompressed_len  INTEGER NOT NULL,

  UNIQUE(channel_id, seq)
);

CREATE INDEX idx_chunks_channel_seq  ON chunks(channel_id, seq);
CREATE INDEX idx_chunks_channel_kind ON chunks(channel_id, kind);
CREATE INDEX idx_chunks_ts           ON chunks(ts);
```

### 4.2 Schema version

```sql
CREATE TABLE schema_version (
  version    INTEGER NOT NULL,
  applied_at TEXT NOT NULL
);

INSERT INTO schema_version VALUES (1, datetime('now'));
```

Migration `002-recordings.sql` adds the recordings (§ 4.3) and version 2.

### 4.3 Recordings (#80)

A terminal's recording, kept only until the user saves or discards it (`002-recordings.sql`):

```sql
CREATE TABLE recordings (
  id                   TEXT PRIMARY KEY,   -- ULID
  channel_id           TEXT NOT NULL,      -- no link to meta.db: a recording outlives its terminal
  host_label           TEXT NOT NULL,      -- the host's name when it started
  title                TEXT NOT NULL,      -- the terminal's resolved title, replaced at the end
  started_at           TEXT NOT NULL,      -- wall clock of the start (the file name, the header's timestamp)
  ended_at             TEXT,               -- NULL while it records
  end_reason           TEXT CHECK(end_reason IN ('stopped', 'exited', 'killed', 'restarted',
                                                 'gone', 'cap', 'interrupted', 'crashed')),
  cols                 INTEGER NOT NULL,   -- the header's size
  rows                 INTEGER NOT NULL,
  duration_ms          INTEGER NOT NULL DEFAULT 0,
  bytes                INTEGER NOT NULL DEFAULT 0,   -- sum of its blocks' sizes
  unmarked_lost_bytes  INTEGER NOT NULL DEFAULT 0,   -- lost to failed writes, not marked in a block yet
  deleting             INTEGER NOT NULL DEFAULT 0 CHECK(deleting IN (0, 1))
);
CREATE UNIQUE INDEX idx_recordings_open_channel ON recordings(channel_id) WHERE ended_at IS NULL;

CREATE TABLE recording_blocks (
  recording_id  TEXT NOT NULL,
  seq           INTEGER NOT NULL,   -- from 1
  data_blob     BLOB NOT NULL,      -- asciicast v3 event lines, each ending with \n
  PRIMARY KEY (recording_id, seq)
) WITHOUT ROWID;
```

**What is recorded.** The output the hub receives from the agent for that terminal (`o`), each size
change the hub applies (`r`), its exit status (`x`) and markers (`m`) for what could not be
recorded: the screen before a start the agent could not draw, a lost agent connection, a storage
error, the storage cap, a hub that stopped without shutting down. Never input. The writer is fed
where the hub receives OUTPUT, not from `chunks`: the spool keeps one timestamp per up-to-one-second
concatenation of frames (§ 5.1), and a recording keeps each frame's time, in milliseconds of the
hub's monotonic clock. A manual start asks the agent for its screen with an ATTACH of its own
(PROTOCOL.md § 3.3), which comes after every OUTPUT the screen holds: that screen is the first event.

**Blocks.** Events are written as one block once 256 KiB are buffered or a second after the first,
at every end and at hub shutdown. A block stores the event lines exactly as the export gives them,
so `bytes` is the exported size. An `o` event never ends inside a UTF-8 sequence: its incomplete tail
waits for the next output, and is written alone before any other event, at the end, or dropped with
a block whose write fails.

**Limits.** One total cap, `[recording] max_total_mb` (1024 by default, CONFIG_REFERENCE.md): a
start is refused once it is reached, and the block that reaches it ends every open recording with a
marker. A recording also ends once its own export reaches 512 MiB. Neither deletes anything.

**Deletion.** Only a save or a discard deletes a recording (`DELETE /api/recordings/:id`): the row is
marked `deleting`, hidden from every route, and its blocks are deleted in the spool GC's bounded
batches, the row with the last one (§ 7.2). A deletion a failure or a hub stop cut short is finished
by the next GC pass or hub start. The GC's age, size and dead-retention rules never touch a
recording; a channel purge or a host deletion leaves its recordings.

## 5. Chunking Strategy

### 5.1 Output Chunks

Terminal output is written to spool.db in chunks:

| Parameter | Value | Rationale |
|-----------|-------|-----------|
| Max chunk size | 256 KB | Avoid large transactions; fast sequential reads |
| Flush trigger | Buffer ≥ 256 KB OR timer 1s | Whichever comes first |
| Codec | `raw` (MVP), `zstd` (P1) | Compression deferred to P1 |

**Flow:**
1. Agent sends OUTPUT (may be batched, typically 1–16 KB)
2. Hub accumulates in memory buffer per channel
3. When buffer ≥ 256 KB or 1s elapsed → write chunk to spool.db
4. Assign seq = previous chunk seq + 1

### 5.2 Snapshot Chunks

Periodic screen state captures (`SnapshotScheduler`):

| Parameter | Value | Rationale |
|-----------|-------|-----------|
| Interval | 3s idle OR 5s forced, only after a change | Balance freshness vs write load |
| Trigger: idle | No OUTPUT received for 3s → request snapshot | Capture stable state |
| Trigger: forced | Every 5s while the screen keeps changing | Guarantee recent snapshot |
| Trigger: detach | On client detach → request snapshot, changed or not | Best state for reconnect |
| Kind | `snapshot` | Distinct from output chunks |

A change is OUTPUT or a resize since the last snapshot was asked for; a channel the hub starts
tracking counts as changed, and so does one whose snapshot request timed out. The idle and forced
triggers ask for nothing on a screen that has not changed: they used to ask every 5 s regardless,
and one idle channel stored 64,509 snapshots of the same screen in five days (#726).

**One snapshot per channel.** Storing a snapshot deletes the channel's previous one, in the same
transaction (`SpoolDAL.insertSnapshot`): nothing reads any but the newest (§ 7.3). Only the
previous one goes there; a backlog an earlier version left is cleared by GC (§ 7).

**Snapshot chunk data:**
```json
{
  "serialized": "<the agent's vt100 screen, as the escape sequences that draw it, then the character-set designations and shift the program holds>",
  "cols": 120,
  "rows": 40,
  "cursorX": 5,
  "cursorY": 38,
  "alternateScreen": false,
  "inputModes": "<the program's input modes, as escape sequences>"
}
```

Stored as JSON in data_blob (kind=snapshot), codec=raw: the snapshot as the hub decoded it, with its
keys in camelCase, whatever fields the agent sent. `alternateScreen` and `inputModes` come from an
agent that says `"input-modes"` (PROTOCOL.md § 3.3, #1012); an older agent's snapshot has neither.

### 5.3 Resize Chunks

```json
{
  "cols": 120,
  "rows": 40,
  "previous_cols": 80,
  "previous_rows": 24
}
```

The `resize` kind is allowed by the table but nothing writes it: the spool keeps no size history.
A recording keeps its own size changes (§ 4.3).

## 6. Cache Index

The `cache_index` table (meta.db) tracks the latest cache state per channel:

```
channel_id → {
  last_snapshot_chunk_id: points to latest snapshot in spool.db
  last_seq: the seq just before that snapshot's
  last_seen_at: when that snapshot was stored
}
```

It is written each time a snapshot is stored (`storeSnapshot`), and deleted with its channel.
Nothing reads it: an ATTACH answered from the spool finds the newest snapshot in spool.db itself
and reads the output after it (`buildAttachPayload`), one answered by the agent relays the agent's
snapshot, and GC goes by chunk age, size, the
channel's status and whether meta.db still has the channel (§ 7), never by this table.

## 7. Garbage Collection

### 7.1 Policy

The bounds are global: no host or channel setting changes them
(`packages/hub/src/session/spool-gc.ts`).

| Parameter | Default | Config key |
|-----------|---------|-----------|
| Max age of a chunk | 7 days | none (`GC_MAX_AGE_HOURS = 168`) |
| Max size per channel, its snapshot included | 10 MB | `[gc] max_size_per_channel_mb` |
| Retention of a dead channel | 24 hours | `[gc] dead_retention_hours` (0 = next run) |
| GC interval | 10 minutes | none; the first run is 10 minutes after the hub starts |
| Longest the GC holds the event loop at once | 25 ms, give or take one step | none (`SLICE_BUDGET_MS`) |

### 7.2 Algorithm

```
Every 10 minutes, unless the previous pass is still running:

1. Delete every chunk of each channel whose status is 'dead' and whose
   updated_at (meta.db) is older than dead_retention_hours, up to the
   highest seq it had when the pass judged it

2. For each channel in spool.db:
   a. If meta.db has no row for it, an orphan: a channel purged or deleted,
      or one whose host was deleted. Delete every chunk it had when the pass
      looked it up, and go on to the next channel
   b. Delete every snapshot older than its newest
   c. Walk down from its newest chunk, counting sizes, the newest snapshot
      first. The first chunk that is not a snapshot and is older than 7 days,
      or takes the channel past max_size_per_channel_mb, is the cut: it and
      every older chunk that is not a snapshot go

3. Delete the blocks of every recording marked for deletion (§ 4.3), in
   the same bounded batches, its row with its last block

4. Run PRAGMA incremental_vacuum on spool.db, a bounded number of pages at a
   time, until the free list is empty
```

**Bounded steps.** node:sqlite is synchronous: whatever SQLite does, the hub's event loop waits
for, every terminal and request with it. So every step of a pass is bounded, and the pass yields
(`setImmediate`) once the next step could take its slice past the budget:

| Step | Bound |
|------|-------|
| A delete | One transaction of at most 256 chunks and about 1 MiB, by seq range on `idx_chunks_channel_seq`, from where the last one stopped |
| Whether a channel is an orphan (2a) | One primary-key lookup in meta.db, and one seek for its highest seq |
| A step of the walk (2c) | 512 chunks, their size read from the row header without loading the data |
| The next channel | One seek on `idx_chunks_channel_seq` |
| `incremental_vacuum` | 128 pages |

Nothing scans a channel's chunks to compute its size, and nothing deletes one row per scan. The
version before #726 did both, recomputing `SUM(LENGTH(data_blob))` before each output chunk it
evicted and excluding snapshots from eviction: on a channel holding 65,000 snapshots that was
0.8 deletions a second, eight minutes of frozen hub out of every ten, and every pass deleted all of
the channel's output while its snapshots kept growing the spool.

**Purges.** Purging a dead channel (`DELETE /api/channels/:id`, `/dead` or `/dead/named`) deletes
its row in meta.db, then answers as it always did. Its chunks follow, deleted as step 2a deletes an
orphan's and followed by step 3, without waiting for the next pass (`SpoolGarbageCollector.purge`).
Passes and purges run one at a time, in the order asked: two side by side would each take a slice in
the same turn of the event loop. So the answer comes before the output is gone. The channel is
listed nowhere, and nothing reads its output any more: an ATTACH to a channel meta.db no longer
holds never reads the spool. (An ATTACH to an ended channel meta.db still holds reads its last
output from the spool, to show it under the pane's exit card, PROTOCOL.md § 4.2, #927.) The spool shrinks over the next seconds, or once the pass already
running has ended. If the hub stops first, the next pass finds what is left
orphaned (2a). A purge used to delete a channel's whole history in one statement, inside the
request: up to 1.5 GB for one channel on a spool grown before #785 (#786).

Deleting a host (`DELETE /api/hosts/:id`) deletes its sessions, channels and `cache_index` rows in
meta.db, and nothing in spool.db: its channels' chunks are orphans, which the next pass deletes.
Before #786 the size cap kept each one's newest snapshot for ever.

A step's checkpoint normally runs on the spool worker (§ 2), rather than in its commit.
If the WAL reaches the 65,536-frame threshold, SQLite can still checkpoint on the hub's thread,
two fsyncs included. Header syncs at WAL rewinds and the remaining disk work can still delay a
step; nothing bounds each step's duration.

### 7.3 GC Safety

- Only the newest snapshot of a channel is ever read: an ATTACH answered from the spool replays it
  and the output after it (`buildAttachPayload`). No code reads an older snapshot, nor
  `cache_index` (§ 6), so step 2b deletes every other one, and storing a snapshot deletes the
  previous one (§ 5.2)
- Step 2 never deletes the newest snapshot: not past the age limit, not alone over the cap. It
  counts in the channel's size, so output goes first
- Output is kept, newest first, as long as it fits the cap and the age limit, whether or not it
  comes after the newest snapshot
- Only steps 1 and 2a, and a purge, empty a channel: one dead past its retention, or one meta.db no
  longer has. A chunk written after the pass judged it, by a channel brought back under its own id,
  has a higher seq and is not deleted
- There is no foreign key from spool.db to meta.db (§ 4.1). A channel is an orphan only if meta.db
  has no row for it when looked up, in the same step that reads its highest seq; no list of known
  ids is read beforehand, since a channel created during the pass would not be on it. The hub stores
  a channel's row before it tracks its output (a spawn, a restart, a restore after a hub restart),
  so a channel created during a pass has its row before its first chunk, and is never taken for an
  orphan
- A pass in progress when the hub stops ends before its next step
- Run incremental_vacuum (not full VACUUM) to avoid blocking writes

## 8. Data Access Patterns

### 8.1 Write Patterns

| Operation | Frequency | Database | Table |
|-----------|-----------|----------|-------|
| OUTPUT chunk write | Continuous (10s–100s/sec) | spool.db | chunks |
| Snapshot write, replacing the previous | Every 3-5s per channel whose screen changes | spool.db | chunks |
| Cache index update | Every snapshot write | meta.db | cache_index |
| Session/channel status | On state change | meta.db | sessions, channels |
| Host CRUD | Rare (user action) | meta.db | hosts |

A tab layout is not written here: the browser keeps it in `localStorage` (§ 3.5).

### 8.2 Read Patterns

| Operation | Pattern | Database |
|-----------|---------|----------|
| ATTACH (snapshot) | Read last snapshot chunk + tail | spool.db |
| Host list | Read all hosts | meta.db |
| Channel list | Read channels for host | meta.db |
| Scrollback | Sequential read of output chunks by seq | spool.db |
| Config resolve | Read host.profile_json + channel.profile_json | meta.db |

### 8.3 Transaction Strategy

- **meta.db writes:** Wrap multi-table updates in transactions (e.g., create session + channel)
- **spool.db writes:** Single INSERT per chunk, no transaction wrapping needed (WAL handles)
- **Cross-DB:** No cross-DB transactions. Use cache_index updates as eventual consistency marker.
  Deleting a channel or a host deletes rows in meta.db only; GC deletes the chunks left behind (§ 7.2).
- **Reads:** No explicit transactions for reads (WAL provides snapshot isolation)

## 9. Migration Strategy

### 9.1 Version Tracking

Each DB has a `schema_version` table. On startup:

```
1. Open DB
2. Read schema_version.version
3. If version is from 1 to the first migration's number less one (a baseline, § 9.3):
   a. Refuse to start, naming the file and its version
4. If version < CURRENT_VERSION:
   a. Run migration scripts in order (v1→v2, v2→v3, ...)
   b. Update schema_version
5. If version > CURRENT_VERSION:
   a. Log "[storage] DB schema version ahead of latest migration - skipping"
   b. Open it as it is
```

Nothing refuses a newer schema: a hub that was downgraded runs on the database a later one
migrated. So a migration must not remove anything an older hub still uses, a column it names
in a statement above all; an unused column is left in place instead. This is the rule from the
first public release on. The baseline (§ 9.3), made before it, is the one exception.

### 9.2 Migration Files

```
packages/hub/src/storage/migrations/
├── meta/
│   ├── 021-baseline.sql
│   ├── 022-unpadded-ssh-pins.sql
│   ├── 023-discovered-default-shell.sql
│   ├── 024-launch-profile-set-by-user.sql
│   ├── 025-launch-profile-report-directory.sql
│   ├── 026-transfers.sql
│   ├── 027-ssh-auth-for-every-ssh-host.sql
│   ├── 028-host-connect-timeout.sql
│   ├── 029-proxy-jump-user-port.sql
│   ├── 030-channel-end-id.sql
│   ├── 031-ssh-port-rules.sql
│   └── ...
└── spool/
    ├── 001-initial.sql
    └── ...
```

Each migration is a **SQL file**, run inside a transaction. Files are discovered by numeric prefix (`001-`, `002-`) sorted lexicographically. The runner reads `schema_version.version`, then applies all files with number > current version in order. Each file name format: `NNN-description.sql` where NNN is zero-padded 3-digit integer.

### 9.3 The meta.db baseline

Before the first public release, the 21 migrations of `meta.db` were squashed into one file,
`021-baseline.sql`, which builds the schema they built and records version 21. It keeps that
number so that the runner leaves a database they brought to 21 as it is, rather than take it
for one ahead of every migration and skip each one that follows (§ 9.1). A new database comes
out at 21 with the baseline's schema, and the next migration is `022`.

A database those migrations left at a version from 1 to 20 cannot be brought up to date: the
migrations it lacks are gone, and the baseline applied over it would stop on a table it already
has. The hub refuses it before it applies anything, and stops, naming the file and its version,
which predates the first public release: move it aside to start fresh (#747). `spool.db`, whose
first migration is `001`, is never refused this way.

The baseline left out what nothing read: the hosts' `host_group`, the free-text group that
host groups replaced, `keep_alive_seconds` and `history_retention_days`, two host settings
removed because nothing read them (the SSH keepalive is fixed, SPEC.md § 5.5, and spool GC has
bounds of its own, § 7), and the `workspaces` table, which nothing used. A database the
migrations built keeps them until someone drops them by hand; the hub neither reads nor writes
them. `spool.db` was not squashed: it still has its one migration.

### 9.4 meta.db migrations after the baseline

| Migration | What it does |
|-----------|--------------|
| `022-unpadded-ssh-pins.sql` | Takes the base64 padding off the SSH pins a hub before #717 wrote, 0.14.3 included: `hosts.ssh_fingerprint` and `hosts.ssh_proxy_fingerprint`, when one is `SHA256:` and 43 base64 characters followed by `=`. The hub spells a key as OpenSSH prints it and compares pins as they are, so without it every host pinned before would report a changed key. Any other value is left as it is. A hub before #717, run again on the database, would see each of these pins, and each one pinned since, as a changed key. |
| `023-discovered-default-shell.sql` | Adds `hosts.discovered_default_shell`, where the default shell a host's agent reports in its HELLO goes from now on (#794). A hub before it wrote that shell into `default_shell` at every connection: a host that has connected (`discovered_shells` set) has that value copied to the new column, so the hub knows its agent's default before the next connection. `default_shell` is left as it is: from #802 on nothing reads or writes it, a host's default being a launch profile, and no released hub ever started a terminal from it. The column stays (§ 9.1). A hub before #794, run again on the database, ignores the new column and writes the agent's default into `default_shell` at the next connection, as it always did. |
| `024-launch-profile-set-by-user.sql` | Adds `host_launch_profiles.set_by_user`: 1 for an override the user set through the hosts' profile routes, 0 for one the hub made from what an agent reported (#800). The hub marks the profile of the default shell a host's agent reports as the host's default only where the host has none, or where the one it has is its own earlier mark, which so follows the agent's default; it never replaces a default the user set, and never marks a profile the user hid. A hub before it marked the agent's at every connection, over the user's, so every row already there is left at 0, the column's default, and none is rewritten. A hub before #800, run again on the database, ignores the column and marks its agent's default at every connection again; a row it adds reads 0. |
| `025-launch-profile-report-directory.sql` | Adds `launch_profiles.report_directory`: 1 for a profile whose PowerShell reports its directory (#839). The hub then says so in the SPAWN of each of its terminals, restarts included, and a Windows agent starts a `pwsh` or `powershell` whose arguments run nothing of their own with a prompt that reports its directory (PROTOCOL.md § 3.2). Every profile already there reads 0, the column's default: the switch changes the command line a shell starts with, and only its user turns it on. No row is rewritten. A hub before #839, run again on the database, ignores the column and starts every profile as it always did; a profile it adds reads 0. |
| `026-transfers.sql` | Adds `transfers` and `transfer_items` (§ 3.9), where uploads are kept so that a restart, a crash or an update loses none (#860). Nothing else is touched. A hub before #860, run again on the database, opens it as one ahead of its migrations (§ 9.1), never names the two tables, and keeps its uploads in memory as it did; a host it deletes takes its uploads' rows with it, through the cascades. Back on a hub with #860, what it left there is read as before. |
| `027-ssh-auth-for-every-ssh-host.sql` | Gives every SSH host stored without `ssh_auth` a method, by the rule `POST /api/hosts` now applies to one sent without it (#917): `key` when its `ssh_key_path` holds something other than ASCII whitespace, `agent` otherwise. Before, such a host was read as key auth when connected to and as the agent when gone through. No other column or row is touched, `updated_at` included; a local host keeps its NULL. A hub before #917, run again on the database, reads each method as stored, and can store an SSH host without one again: back on a hub with #917, connecting to it or through it is refused. |
| `028-host-connect-timeout.sql` | Adds `hosts.connect_timeout_seconds`, NULL for every host already stored (#1034): how long each wait of a connection to the host may last, 20-120 s. NULL keeps the limits as before, or takes `ConnectTimeout` from `~/.ssh/config` when it is 20 s or more. A hub before #1034 ignores the column. |
| `029-proxy-jump-user-port.sql` | Adds `hosts.ssh_proxy_user` and `hosts.ssh_proxy_port`, NULL for every host already stored (#1047): the user and port a jump linked to a saved host (`ssh_proxy_host_id`) is reached with when its `ProxyJump` wrote its own, over the saved host's. NULL follows the saved host. A hub before #1047 ignores the columns. |
| `030-channel-end-id.sql` | Adds `channels.end_id`, NULL for every channel already stored (#932): the ULID the hub gives each end of a terminal, sent with CHANNEL_STATE `dead` and CHANNEL_DEAD so a window can tell an end it showed from a newer one. An end recorded before it has none. A hub before #932 reads the channels table with SELECT * and maps named fields, so it ignores the column, and leaves an earlier end's id in a row it restarts and ends. |
| `031-ssh-port-rules.sql` | Adds empty tables for saved local forwarding rules and authorized host routes (#1265). Existing hosts and sessions remain intact. Older hubs can still delete a host, and its rules and route authority are deleted by the schema. |
| `034-log-detail.sql` | Adds `log_detail_machines` (§ 3.11), empty, and the two triggers that delete a host's row (#1339). A hub before #1339, run again on the database, never reads the table; the triggers still delete the row of a host it deletes or converts. |
| `035-trusted-pairings.sql` | Adds `auth_tokens.trusted` (§ 3.12), 0 for every device already paired (#96). A hub before #96 ignores the column: its start ends every pairing, trusted ones included. |

## 10. Backup & Restore

### 10.1 Backup

```bash
# Full backup (both DBs) — paths shown for Linux, see SPEC.md § 7 for Windows.
# Stop the hub first: a copy taken while it runs can miss what is still in the -wal file.
cp ~/.local/state/lasterm/meta.db backup/meta.db
cp ~/.local/state/lasterm/spool.db backup/spool.db

# Config-only backup (tiny, recommended for sync)
cp ~/.local/state/lasterm/meta.db backup/meta.db
cp ~/.config/lasterm/config.toml backup/config.toml
# spool.db is not regenerated from anything: leaving it out loses the terminals' output
# history and snapshots, and nothing else
```

**Online backup (while hub running):** not built. `node:sqlite` offers SQLite's backup API as an
asynchronous function of the module, `backup(database, destination)`, which copies a live
database a few pages at a time; nothing in the hub calls it yet.

### 10.2 Workspace Export/Import

Not built: there is no `lasterm workspace` command, and the hub keeps no layout (§ 3.5).
Hosts can be imported from `~/.ssh/config` (`POST /api/hosts/import`, PROTOCOL.md § 6).

## 11. Data Lifecycle

```
Channel created (BORN)
  │
  ├─ Output flowing → chunks accumulate in spool.db
  ├─ Snapshots taken while the screen changes → each replaces the last
  ├─ cache_index updated with every snapshot
  │
  Channel LIVE → ORPHAN → LIVE (reconnect cycle)
  │
  Channel DEAD (PTY exited)
  │
  ├─ Data retained for dead_retention_hours (24 h by default)
  ├─ Scrollback still readable from spool.db
  │
  GC runs (every 10 min, § 7)
  │
  ├─ Snapshots but the newest deleted
  ├─ Output older than 7 days, or past max_size_per_channel_mb, deleted;
  │  newest snapshot kept
  │
  Channel dead for longer than dead_retention_hours
  │
  ├─ All its chunks deleted; its channel row and cache_index entry stay
  │  until the channel is deleted
  │
  Channel purged, or its host deleted
  │
  └─ Its rows deleted from meta.db at once; its chunks right after a purge,
     at the next GC pass after a host is deleted, in GC's bounded batches

Session closed
  │
  ├─ Its row kept while a channel row names it (§ 3.3)
  │
  A hub start
  │
  └─ Its row deleted by the first start at which no channel row names it
```

## 12. Logs

Besides the two databases, Lasterm keeps logs, in the state directory unless the table says
otherwise. None is encrypted. Each is bounded except `agent-daemon.log`, which receives almost
nothing. What goes into a log, and what never does, is in CLAUDE.md (Logging) and SECURITY.md § 7.

| File | Written by | Bound |
|------|-----------|-------|
| `logs/hub.jsonl` | The hub: its security events (SECURITY.md § 7.1), and its diagnostics when started through `main.ts` | Moves to `hub.jsonl.old` at 10 MB, replacing the one before |
| `hub-daemon.log` | What `lasterm start --daemon` printed | Copied to `hub-daemon.log.old` and emptied at 10 MB |
| `hub.log` (the desktop's application data directory) | What the desktop's hub printed | Moves to `hub.log.old` at 10 MB |
| `logs/channels/` | Nothing: a hub started through `main.ts` makes the directory, and no hub writes a channel log into it (SPEC.md § 7) | — |
| `logs/agent-daemon.YYYY-MM-DD.jsonl` | An agent daemon, one file per UTC day it logs something | The `[logging] agent_files_kept` most recent files are kept (7 by default, `0` keeps all); older ones are deleted (below) |
| `logs/agent-detail.<UTC time>.<pid>.<number>.jsonl` | An agent, daemon or stdio, while a hub asks it for detailed logging | 48,000,000 bytes over all the agents that write in the folder; the oldest finished file goes first (§ 12.2) |
| `logs/agent-detail.lock` | Nothing: agents take turns through it to make room (§ 12.2) | Empty |
| `logs/hub-detail.<UTC time>.<pid>.<number>.jsonl` | The hub, while detailed logging is on for a machine | 48,000,000 bytes, apart from the agents'; the oldest finished file goes first (§ 12.3) |
| `agent-daemon.log` | What an agent daemon printed outside its log: a refused start, a panic, `systemd-run`'s complaint on a remote host | Not bounded. Every launch appends to it |

On a remote host the agent daemon's files are under that host's state directory
(`$XDG_STATE_HOME/lasterm`, or `~/.local/state/lasterm`), which only that host's user reads.

A client can download the files of `logs/` that an agent or the hub writes, those of a remote host
included, as one archive (PROTOCOL.md § 6, "The logs of a machine"). It is made as it is sent: neither
the hub nor the host keeps a copy.

### 12.1 The agent daemon's log (#646)

A daemon writes one file per day (UTC), named by `tracing-appender`'s daily rotation:
`logs/agent-daemon.2026-09-29.jsonl`. A day with nothing to log has no file, so what is kept is
the most recent *days with activity*, not calendar days. At INFO a daemon logs its lifecycle and
little else; the count caps files, not bytes, and a daemon left at `trace` fills its day's file as
fast as it runs.

- **Kept:** the `agent_files_kept` most recent files, by the date in their name. The hub passes
  the number to every daemon it starts, local or remote, as `--log-files-kept`. A change in
  Settings reaches a daemon when it next starts; one already running keeps the number it was given.
- **Deleted:** when the daemon starts, and when a new day's file starts. Only regular files named
  `agent-daemon.YYYY-MM-DD.jsonl` are deleted; nothing else in `logs/`. A file that cannot be deleted (on Windows, one another program holds without sharing
  deletion) is said in a warning in the log, and tried again on the next of those occasions.
- **Never renamed.** Nothing moves a file aside: a rename that is refused would leave the daemon
  appending to a full file, which is the growth this replaced.

### 12.2 An agent's detailed logging (#1339)

While a hub asks for it (LOG_DETAIL, PROTOCOL.md § 3.23), an agent also writes what it does to files
of its own, `logs/agent-detail.20261222T132754713Z.4711.1.jsonl`: JSON Lines whatever `--format`
says, each `{ timestamp, level, fields: { message, … } }`. Its usual log keeps its files and level.

**What is in them.** The messages both ways by type, ids, sizes, counts, durations, versions, error
codes, and the steps of a connection. SECURITY.md § 7.2 says what never is.

- **Counted, not listed:** OUTPUT, HEARTBEAT, SNAPSHOT_REQ and SNAPSHOT_RES, RESIZE, BELL,
  TITLE_CHANGE, PROCESS_TITLE, NOTIFICATION and CWD_CHANGE, per terminal and type (HEARTBEAT and
  its answer per connection): at most one line per 10 seconds, with how many, and for OUTPUT how
  many bytes the terminal printed. A terminal that ends, a connection that closes and the end of
  recording write the counts under way.
- **Typing** (INPUT, the PASTE messages, input refused): one line, then none for that terminal and
  type for 10 seconds, with no number, size or sequence.
- A count says what the agent read from its connection, or gave to it, while it recorded, not what
  arrived at the other end.
  What a terminal prints while its hub is away counts when it is handed to the next connection.

**Their room.** 48,000,000 bytes in a folder, whatever the number of agents.

- A file holds at most 1,000,000 bytes, and its whole size is counted while its agent writes it.
- To make room, the oldest file goes first, by the time in its name. A new file's time is later than
  the latest one there, so that a clock set back does not make it the oldest.
- Only a regular file with exactly such a name, that no agent is writing any more, is deleted.
- Agents that share a folder make room one at a time, through `agent-detail.lock`.
- A disk that refuses both a line and the removal of its part written leaves that part as the end of
  the file.
- When there is no room, or a file cannot be written, the new lines are lost, and the usual log says
  so once: a terminal never waits for them.

### 12.3 The hub's detailed logging (#1339)

For each machine it is turned on for (SPEC.md § 6.2), the hub writes what it does to
`logs/hub-detail.20261223T041120000Z.4711.1.jsonl`, whichever entry point started it and whatever
`[logging] output` says. Each line is `{ ts, lvl, msg, … }`; the last line of a file can be cut short,
when the hub died or the disk failed while it was written.

- **Whose line.** One about a remote host carries its id in `hostId`; one without it is about this
  computer. A line is written only while its machine is on.
- **What is in them.** The messages both ways between the hub and an agent, by type, as in § 12.2:
  listed, counted, or, for typing, told once per 10 seconds. A count holds what the hub read, or gave
  to the connection, its own queue included. Then the steps of each connection, numbered in
  `connection`: `started`, `ssh_ready`, `agent_deployed`, `agent_started`, `hello`, `adopted`,
  `closed`, and `failed` with a `category`; a password or a key refused and asked for again is a
  `failed`, then another `started` if the host is tried again. Then what else the hub says at INFO, WARN and ERROR about a
  host, its terminals and their recordings: the message, and the terminal's id alone.
- **Their room.** 48,000,000 bytes in the folder, apart from the agents' files: 1,000,000 bytes a file,
  the oldest going first, and only regular files with exactly such a name. One hub at a time writes
  there, the one that holds the state directory's lock.
- **Never in the way.** Lines wait for the disk in a bounded queue. What cannot be written is lost,
  and the hub says so once, at ERROR, on its own output.
