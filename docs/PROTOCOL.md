# lasterm — Protocol Specification

> Version: 1 (MVP)
> Status: draft
> Last updated: 2026-11-06

## 1. Framing

All messages (hub↔agent and hub↔UI) use the same framing:

```
┌────────────────┬──────────────────────────────┐
│ 4 bytes LE     │ MessagePack payload          │
│ (payload len)  │ (variable length)            │
└────────────────┴──────────────────────────────┘
```

- **Length prefix:** 4 bytes, little-endian unsigned 32-bit integer
- **Max frame size:** 10 MB (hard limit, reject larger)
- **Payload:** MessagePack-encoded object with `type` field (string)

### 1.1 Why MessagePack

- Native Uint8Array support (no base64 for terminal output)
- ~30% smaller than JSON for binary-heavy payloads
- Same schema flexibility as JSON (no code generation)
- Library: `@msgpack/msgpack`

### 1.2 Frame Reading

```
1. Read 4 bytes → payloadLength (LE uint32)
2. If payloadLength > 10MB → protocol error, close
3. Read payloadLength bytes → payload
4. Decode as MessagePack → message object
5. Dispatch on message.type
```

### 1.3 Debugging

No command decodes frames: the `decode` subcommand an earlier draft showed here was never built,
and `lasterm --help` lists what exists (SPEC.md § 3.3). At `[logging] level = "debug"` the agent
logs a one-line summary of each message a hub sends it: its type and a channel id's first
characters, never the bytes it carries. It logs none for INPUT, PASTE and PASTE_CANCEL, at any
level: a line per key would record when and how fast someone types.

An agent that says `"log-detail"` can be asked for more while it runs, with LOG_DETAIL (§ 3.23).

## 2. Transport Layers

### 2.1 Hub ↔ Agent (stdio — SSH)

```
Hub ──── ssh2 session ──── Agent
             │                                │
             │ stdin  ◄────── framed messages ──────► stdout
             │                (MessagePack)
             │ stderr ──────  log output (text, not framed)
```

- Agent reads frames from stdin, writes frames to stdout
- stderr reserved for log output (not parsed by hub)
- SSH close = agent gone → hub enters reconnect loop
- A hub that stops reading stdout holds back the agent's terminals, as a daemon's connection does
  (§ 2.1b)
- Only remote agents run on stdio. The local agent is always a daemon (§ 2.1b)

### 2.1b Hub ↔ Agent (UDS — daemon mode)

```
Hub ──── Unix domain socket / named pipe ──── Agent (daemon)
                    │                              │
                    │ bidirectional framed messages │
                    │ (MessagePack, same framing)   │
```

- Agent runs as a standalone daemon: `lasterm-agent --daemon --socket <path>`
- Hub connects to the UDS via `connectOrLaunch(socketPath, config, binaryPath)`. A remote daemon's
  socket is reached through the host's SSH connection, over a `direct-streamlocal` channel, or
  through `lasterm-agent --attach` in an exec channel where the SSH server refuses that channel
  (SPEC.md § 3.2, #755); what either carries is the same
- Same length-prefixed MessagePack framing as stdio
- Connection displacement: a daemon serves several hubs at once, one connection per hub, and a new
  connection replaces only the same hub's previous one (§ 3.1b). The replaced connection gets
  `ERROR { code: "DISPLACED" }`, then EOF
- A terminal's output and events (CHANNEL_EXIT, TITLE_CHANGE, PROCESS_TITLE, CWD_CHANGE, BELL,
  NOTIFICATION, LOG) go to the current connection of the hub that owns the terminal, whichever of its
  connections spawned it (#549, § 3.1b).
  Replies (SPAWN_OK, ATTACH_OK, SNAPSHOT_RES, ERROR) go to the connection that asked. A CWD_CHANGE
  that answers a CWD_QUERY is an event too (§ 3.20).
- Agent queues output and events while no hub is connected: each channel's newest, up to 1 MiB per
  channel and 16 MiB per hub, the oldest dropped first and a channel's CHANNEL_EXIT always kept
  (SPEC.md § 3.2). Each hub has its own queue, flushed only to that hub's next
  connection, as soon as it has authenticated: before its channel state and before any reply. A
  CHANNEL_EXIT queued while the hub was away therefore never follows the SPAWN_OK of a terminal
  restarted under the same id
- A connected hub that does not read holds back its own terminals: once 1 MiB of their output waits
  for its connection, the agent stops reading them until it drains to 256 KiB, and their programs
  block (SPEC.md § 3.2, #553). Nothing is dropped. INPUT and every request are still acted on, and
  replies are never held back, though each goes out behind the output already queued
- On reconnect: agent sends HELLO, reads the hub's AUTH, then enumerates channel state (see section 3.16)

### 2.2 Hub ↔ UI (WebSocket)

```
UI ──── wss://127.0.0.1:<port>/ws ──── Hub
             │                         │
             │ binary WS frames        │
             │ (one frame = one msg)   │
```

- WS binary mode (opcode 0x02)
- Each WS message = one MessagePack-encoded message (no length prefix needed)
- First message must be AUTH with valid token

### 2.3 Hub ↔ UI (REST)

Standard HTTP JSON API for CRUD. See section 6.

## 3. Message Types — Hub ↔ Agent

### 3.1 HELLO (Agent → Hub)

First message, sent immediately on start.

```typescript
{
  type: "HELLO",
  version: 1,
  agent_version: "0.12.0",
  capabilities: ["multiplex", "resize", "snapshot", "launch-profiles", "env-modes", "cwd",
                 "input-modes", "paste-stream", "files", "log-detail"],
                            // a daemon adds "hub-identity"
  available_shells?: string[],  // the shells the agent found on its host
  default_shell?: string,       // the shell it starts when a SPAWN names none (below)
  logs_dir?: string,            // the folder of its log files on its own machine (STORAGE.md § 12);
                                // absent when it cannot tell it
  visual_hints?: {              // declared, never sent: no agent sends hints (SPEC.md § 4.4)
    badge?: { text: string, color: string },
    theme_overlay?: Record<string, string>
  }
}
```

**The default shell.** On Unix, `SHELL`, else `/bin/sh`. On Windows (#804), PowerShell 7
(`pwsh.exe`), else Windows PowerShell (`powershell.exe`), else `COMSPEC`, else `cmd.exe`; the
Command Prompt stays one of the `available_shells`. A Windows agent finds each PowerShell where its
`PATH` first finds it (a Store install's alias in `WindowsApps` included), lists them in that order
before `COMSPEC`, and names the default exactly as `available_shells` does, since the hub finds a
shell's profile by its path. A shell found inside a Store package, under
`%ProgramFiles%\WindowsApps\<package>\`, is reported by its app execution alias,
`%LOCALAPPDATA%\Microsoft\WindowsApps\<file name>`, or, when there is none, not at all: the search
goes on in the next `PATH` directories. The package's directory is named for its version and goes
with the next Store update, so it is never reported (#818). An alias in a folder named for the
app's package family, `%LOCALAPPDATA%\Microsoft\WindowsApps\<package family>\<file name>`, is
reported by the alias beside that folder when it exists, so that one shell has one path (#821).

Each shell is reported once (#821). A Unix agent lists each line of `/etc/shells` that exists, and
`SHELL` first when they hold no such file, keeping the first spelling of each file: with a merged
`/usr`, `/bin/bash` and `/usr/bin/bash` are one shell, reported as `/bin/bash`, and so is the
default when `SHELL` is `/usr/bin/bash`. A link to a file of another name, such as `rbash` to
`bash`, stays a shell of its own, since those behave by the name they are started under.

The hub records them on the host as `discovered_shells` and `discovered_default_shell` (§ 6), and
seeds a launch profile for each shell, marking the default one's as the host's default profile
where the host has none, or has only the mark an earlier HELLO left, so that mark follows the
agent's default. A default profile the user set (`PUT /api/hosts/:id/profiles/:profileId`) is never
replaced, and a profile the user hid is never marked (#800). The host's default profile is what a
new terminal starts there, the local host's as an SSH host's (§ 4.4, #802).

**Capabilities.** The hub logs the list, and gates on it `adapts_input`, which follows `"input-modes"` (§ 4.2), `streams_paste` and its PASTE relay, which follow `"paste-stream"` (§ 3.21, § 4.21), and how it reads the end of a STOP, which follows `"stop-accepted"` (§ 3.17): every agent it can meet has the others but `"hub-identity"` and `"stop-accepted"`, which only daemons say, and `"stop-accepted"` only daemons released with it, and `"log-detail"`, which only agents released with it say. `"multiplex"` means agent supports multiple channels per process; `"snapshot"`, that it answers SNAPSHOT_REQ; `"resize"`, that it takes RESIZE. `"launch-profiles"` means an agent that takes SPAWN's elevation fields. `"env-modes"` means an agent that builds each terminal's environment itself from SPAWN's `env_mode`, `env_unset` and `login_shell` (§ 3.2), and answers ENV_QUERY (§ 3.18). `"cwd"` means an agent that sends CWD_CHANGE and answers CWD_QUERY (§ 3.20). `"files"` means an agent that answers FILES_LIST and FILES_STAT (§ 3.22): the hub lists and stats a host's files through it, and through its own ways only without it (§ 6, Host Files). `"input-modes"` means an agent that sends the terminal's input modes and alternate screen with each snapshot (§ 3.3) and writes paste markers and cursor keys in its program's form (§ 3.4); the hub tells the UI so with `adapts_input` (§ 4.2, § 4.4). `"paste-stream"` means an agent that takes a paste as PASTE chunks, acknowledges each once its terminal took it, and writes and closes its markers itself (§ 3.21); the hub tells the UI so with `streams_paste`. `"hub-identity"` means a daemon that serves several hubs at once, each owning its own channels, requires AUTH (§ 3.1b) and understands STOP (§ 3.17). `"stop-accepted"`, said by a daemon only, means it answers a STOP it takes with STOP_ACCEPTED before its connection ends (§ 3.17, #700): the hub reads a close after STOP as the stop only after it. `"log-detail"` means an agent that takes LOG_DETAIL (§ 3.23); one that does not say it answers that message with an ERROR.

### 3.1b AUTH (Hub → Agent, daemon mode)

The first frame the hub sends on a daemon connection, after HELLO.

```typescript
{
  type: "AUTH",
  token: string,      // checked against the daemon's auth.json, when it has one
  hub_key: string     // names the hub; 64 lowercase hex characters (#127)
}
```

**Token.** The local daemon reads the same `auth.json` as the hub and gets the primary token. A
remote daemon gets an empty token: the hub's token opens the hub, and a machine it merely reaches over
SSH is never given it.

**Hub key.** Each hub has a key, created once in its state directory as `hub-key` (SPEC.md § 7,
SECURITY.md § 3.6). The daemon takes the lowercase hex SHA-256 of the key's string
as the connection's **owner**, keeps only that, and compares it in constant time.

**When the hub sends it:**

| Agent | AUTH sent |
|-------|-----------|
| Local daemon | `{ token: <primary token>, hub_key }`, as soon as HELLO is in |
| Remote daemon (over SSH) | `{ token: "", hub_key }`, before the hub waits for the channel state |
| stdio | nothing: a stdio agent is a child of one connection |

A daemon requires AUTH as the first frame after HELLO, with or without an
`auth.json`, and takes the owner from its `hub_key`. What the hub sends right behind its AUTH is kept
and processed once the channel state is sent. A connection is refused, sent one `ERROR` without a
`channel_id`, and closed, when:

| What came | `ERROR` code |
|-----------|--------------|
| Nothing within 5 s | `AUTH_REQUIRED` |
| A first frame that is not AUTH, or an AUTH without `hub_key` | `AUTH_REQUIRED` |
| An AUTH whose token does not match the daemon's `auth.json` | `AUTH_INVALID` |
| An AUTH with an empty `hub_key` | `AUTH_INVALID` |

Nothing else of a refused connection is acted on, and it is told nothing of the channels. A daemon
whose `auth.json` is missing beside a `meta.db`, unreadable or malformed refuses every AUTH, one with
an empty token included.

**What the owner decides.** SPAWN makes the connection's owner the channel's owner, for good. INPUT,
RESIZE, DESTROY, ATTACH and SNAPSHOT_REQ on a channel another owner holds behave exactly as for an
unknown channel. Everything a channel emits goes to its owner's current connection, or to that
owner's own bounded queue while it has none. `AGENT_CHANNEL_STATE` lists only the owner's channels
(§ 3.16). A new connection replaces only its own owner's previous one, which gets `DISPLACED`: to a
hub, `DISPLACED` means a newer connection of its own took over, and the stale one is dropped quietly.

### 3.2 SPAWN / SPAWN_OK / SPAWN_ERR

```typescript
// Hub → Agent
{
  type: "SPAWN",
  request_id: string,
  channel_id?: string,  // hub-provided ID for warm restart; if omitted, agent generates one
  shell?: string,       // "/bin/bash"; only a shell the terminal has of its own, on a restart too (#583);
                        // absent: the agent's default shell, HELLO's default_shell (§ 3.1): SHELL on
                        // Unix, a PowerShell on Windows (#804)
  args?: string[],      // the shell's arguments; absent when there are none
  cwd?: string,         // only a directory the terminal has of its own, on a restart too (#581);
                        // absent: the agent's user's home (HOME on Unix, USERPROFILE on Windows),
                        // or where the agent runs when that is not a directory
  env?: Record<string, string>,  // set after env_unset: the scopes', the launch profile's, the request's
  cols: number,         // terminal columns; the hub sends 80 when its client gave none
  rows: number,         // terminal rows; the hub sends 24 when its client gave none
  env_mode: "inherit" | "minimal",  // what the environment starts from; unknown = inherit.
                        // Required: a SPAWN without it does not decode (INVALID_MESSAGE)
  env_unset?: string[], // removed before env is applied: what a scope set to null
  login_shell?: boolean, // start the shell as a login shell (Unix agents, known shells)
  report_directory?: boolean, // the launch profile's switch: a PowerShell that reports its
                        // directory (Windows agents; #839). Absent when off
  direct_process?: boolean,   // a launch profile's `process` mode; the agent ignores it
  elevated?: boolean,         // run the shell elevated; the hub asks it of a local agent only
  elevation_method?: string,  // "sudo", "doas", "pkexec", "gsudo" or "custom"
  custom_command?: string,    // the elevation command, for "custom"
  elevation_secret?: string   // the password an elevated SPAWN needs (§ 4.10)
}

// Agent → Hub (success)
{
  type: "SPAWN_OK",
  request_id: string,
  channel_id: string
}

// Agent → Hub (failure)
{
  type: "SPAWN_ERR",
  request_id: string,
  code: string,         // "SHELL_NOT_FOUND", "PERMISSION_DENIED"
  message: string
}
```

A warm restart reuses the channel id of the terminal it replaces, so an id
names a *terminal*, not a workload: after the DESTROY that precedes the SPAWN,
the same id can briefly cover the shell that is ending and the one that is
starting. Inside the agent only the pid tells them apart, and the reader of the
ending shell must speak for its own pid alone — one that waited on whatever the
id held wedged the agent for good (#432). No CHANNEL_EXIT is sent for a
workload whose id has already been taken over: the hub asked for it to end and
has the SPAWN_OK that says what replaced it.

A workload whose program ended by itself keeps its id until its CHANNEL_EXIT
has been routed to its hub's connection or away queue (#1089). Until then a
hub that connects may be told the channel is there (`AGENT_CHANNEL_STATE`), and
it gets the CHANNEL_EXIT too, before or after that state (§ 3.16 allows an exit
before CHANNEL_STATE_END). A SPAWN reusing the id is refused while the exit is not
sent yet, and once the exit is sent it waits until the exit is routed, so the
exit always comes before that SPAWN's SPAWN_OK. A DESTROY of the channel while
its exit is not sent yet frees the id for the restart's SPAWN that follows, and
turns that workload into a torn-down one, whose exit follows the rules below
(#1113).

A workload torn down before its CHANNEL_EXIT was sent (DESTROY, or the agent
ending) still sends that exit (#1113). Once sent, it comes before the SPAWN_OK
of any SPAWN of that id handled after it: such a SPAWN waits until the exit is
routed. No order is promised against a refusal of that SPAWN. None is sent once
a SPAWN has started a workload under the id. It is not listed to a connecting
hub (`AGENT_CHANNEL_STATE`, § 3.16) and does not count among the channels other
hubs hold (`other_owner_channels`, § 3.16, § 3.17): the hub that destroyed it
let it go.

From its DESTROY on, a destroyed workload's reader
sends nothing but its CHANNEL_EXIT: no OUTPUT, LOG, title, directory, bell,
notification or snapshot reply (an ATTACH reaching it then gets
`CHANNEL_NOT_FOUND`) (#1121). The SPAWN_OK
of a SPAWN of the id handled after that DESTROY comes after every frame that
workload sent before it, when that connection is its owner's current one; no
order is promised against a refusal (SPAWN_ERR), as for the exit. A kill or a
session close therefore also drops the destroyed shell's last output. The agent
ending (STOP, a signal) is not a DESTROY: its terminals keep speaking until
their exit.

The hub, which sent the DESTROY, does not apply that exit while the restart can
still succeed. It drops it once the restart's SPAWN_OK says a new workload holds
the id; otherwise it records it as the terminal's end, with `end_reason:
"killed"`, or `"stopped"` while the host's agent is being stopped or the hub
quits (§ 4.7). An exit that comes only after the restart failed is recorded the
same way. An agent older than this ordering may send the destroyed shell's exit after
the SPAWN_OK; the hub then reads it as the new run's end, until that agent is
replaced (SPEC.md § 3.3, #805). Such an agent may likewise send the destroyed
shell's last output, title or directory after the SPAWN_OK, which the hub then
shows in the new run (#1121).

**The environment a terminal starts with (`env-modes`, #576).** The agent builds it whole and
starts the PTY from a cleared environment, in this order:

1. The base. `inherit`: the agent's own environment. `minimal`: only these, taken from the agent's
   environment, never invented — Unix: `HOME`, `USER`, `LOGNAME`, `SHELL`, `PATH`, `LANG`,
   `LANGUAGE`, `LC_*`, `TZ`, `TMPDIR`, `XDG_RUNTIME_DIR`; Windows: `SystemRoot`, `SystemDrive`,
   `windir`, `ComSpec`, `PATHEXT`, `Path`, `USERPROFILE`, `USERNAME`, `USERDOMAIN`, `HOMEDRIVE`,
   `HOMEPATH`, `APPDATA`, `LOCALAPPDATA`, `TEMP`, `TMP`, `ProgramData`, `ALLUSERSPROFILE`,
   `PUBLIC`, `ProgramFiles*`, `ProgramW6432`, `CommonProgramFiles*`, `CommonProgramW6432`,
   `PROCESSOR_*`, `NUMBER_OF_PROCESSORS`, `OS`, `COMPUTERNAME`, `PSModulePath`.
2. The inherited `NO_COLOR` is dropped.
3. The identity is set, over whatever was inherited: `TERM=xterm-256color` (Unix agents only;
   ConPTY translates on Windows), `COLORTERM=truecolor`, `TERM_PROGRAM=lasterm`,
   `TERM_PROGRAM_VERSION=<agent version>`.
4. `env_unset`, then `env`: a profile can remove or change any of the above.
5. What elevation needs, last.

On Windows names compare without case: `Path` and `PATH` are one variable, which keeps the casing
it first had. A name that is empty or holds `=` or NUL, and a value holding NUL, are skipped.

`login_shell` asks for a login shell. A Unix agent then adds `-l` when `args` is empty and the
shell is one known to take it (`bash`, `zsh`, `ksh`, `mksh`, `fish`, `sh`, `dash`, `ash`, by file
name); arguments the request names are passed as they are. A Windows agent ignores it. The hub asks
for one only on an SSH host, for the shell the host's agent reported as its default (or none named),
with no arguments, as a shell rather than a direct process: `ssh host` gives a login shell, and a
remote terminal takes its place. Local terminals are unchanged.

`report_directory` has a PowerShell report its directory at every prompt (#839), which the agent
cannot read from its process: `Set-Location` moves PowerShell's location, not its process directory
(§ 3.20). A Windows agent acts on it for a shell whose file name is `pwsh` or `powershell` (with or
without `.exe`, in any case), when every argument is one PowerShell takes without running anything
of its own: `-NoLogo`, `-NoProfile`, `-NoProfileLoadTime`, `-NonInteractive`, `-Interactive`,
`-Login`, `-STA`, `-MTA`, `-NoExit`, and `-ExecutionPolicy`, `-WindowStyle`, `-WorkingDirectory`,
`-InputFormat`, `-OutputFormat` or `-SettingsFile` with their value, spelt with `-`, `--` or `/`, in
full or as PowerShell abbreviates them. It then adds `-NoExit` (unless given) and
`-EncodedCommand <script>`, after the `${VAR}` expansion of `args`. The
[PowerShell directory snippet](CONFIG_REFERENCE.md#following-powershells-directory)
runs after the user's `$PROFILE` and keeps its `prompt`. It makes that prompt write OSC 7
(`file://<host>/<path>`) first, which the agent reads as a shell report.
Any other arguments are passed as they are: `-Command`, `-File`,
`-EncodedCommand`, `-CommandWithArgs`, `-Version`, `-Help`, a session configuration, a script named
on its own, a parameter the agent does not know. A Unix agent ignores it, and so does an agent
before #839. The hub sends it whenever the terminal's launch profile has it on: on the first start,
on a restart, on a new agent, and when a window brings back an ended terminal, from the profile it
was started from, as the profile says now.

The agent logs the mode, `login_shell`, `report_directory` and the counts of `env` and `env_unset`,
never a name or a value.

### 3.3 ATTACH / ATTACH_OK

Re-attach to existing channel (after reconnect).

```typescript
// Hub → Agent
{ type: "ATTACH", channel_id: string, request_id?: string }

// Agent → Hub
{
  type: "ATTACH_OK",
  channel_id: string,
  request_id?: string,  // the ATTACH's, echoed
  snapshot: {
    serialized: string,
    cols: number,
    rows: number,
    cursor_x: number,
    cursor_y: number,
    alternate_screen?: boolean, // the program is in the alternate screen (#1012)
    input_modes?: string        // every input mode the program set, as escape sequences (#1012)
  },
  last_seq: number
}
```

`serialized` draws the visible screen (vt100's `contents_formatted`), then sets the character sets
the program holds (#1013): the designations of G0–G3 that differ from US (`ESC ( f`, `ESC ) f`,
`ESC * f`, `ESC + f`), then the shift into GL when it is not G0 (SO, `ESC n`, `ESC o`). Where a
restore of the cursor (DECRC, `?1049l`) left the active set different from the shifted G's, the
shifted G is designated as the active set. vt100 does not follow character sets, so the agent
follows them as xterm 6.0.0 does and stores each character drawn through DEC Special Graphics as
the one xterm draws (`┌` for `l`); the bytes it sends as OUTPUT are the program's own. An agent that says
`"input-modes"` also sends `alternate_screen` and `input_modes`; an older one sends neither.
`input_modes` sets each mode whatever a terminal held before: a reset of the mouse modes, the mouse
encodings and the cursor style (`ESC[?9l ESC[?1000l ESC[?1002l ESC[?1003l ESC[?1005l ESC[?1006l
ESC[0 q`), then vt100's `input_mode_formatted` (keypad, cursor keys and bracketed paste in either
state, then the mouse mode, encoding and cursor style when not the default), then `ESC[?1004h` or
`ESC[?1004l` for focus reporting, which the agent follows itself. The agent also follows DECSTR
(`CSI … ! p`, any parameters), which resets cursor keys, the keypad, bracketed paste, focus, the
cursor style, cursor visibility and the attributes as xterm does, and RIS (`ESC c`), at their place
in the stream. Not carried: the scroll region, origin mode, the saved cursor, autowrap, insert mode,
the character sets saved with the cursor, the normal screen behind an alternate one, and the mode
forms vt100 does not follow (`?66`, `?1047`, `?1016`).

An ATTACH the agent cannot answer, for a channel it does not have or cannot see (§ 3.1b), gets
`ERROR { code: "CHANNEL_NOT_FOUND", channel_id, request_id }`. The hub names every ATTACH with a
`request_id`, and the agent echoes it in the ATTACH_OK or the ERROR that answers it, and in nothing
else. That is how the hub tells the answer from an ERROR about the same channel for another reason:
an INPUT or a RESIZE to a terminal the agent does not have gets the same `CHANNEL_NOT_FOUND` with
the same `channel_id`, and an INPUT can get `INPUT_DROPPED` (§ 3.4), while an ATTACH waits (#767).
An ERROR without the ATTACH's `request_id` never answers it, and is handled as itself.

The agent answers every ATTACH it receives, and at once. The snapshot comes from the channel's
reader, which serves it while it reads the PTY, and sends the ATTACH_OK into the channel's output
stream (§ 3.5): it reaches the connection that asked after every OUTPUT of the channel whose bytes
the snapshot shows, and before every OUTPUT it does not show (#931). `last_seq` is the `seq` of the
last read before the snapshot, so on that connection the OUTPUT before it has `seq <= last_seq` and
the OUTPUT after it `seq > last_seq`; it is 0 before the terminal's first read. The output the agent
sends ends between escape sequences and characters, so a pane that draws the snapshot and then that
OUTPUT parses it from the start of a sequence (#954), except after a sequence held past 64 KiB or
once the PTY has closed (§ 3.4). An agent before #931
sent 0 whatever it held, and its ATTACH_OK could overtake output its snapshot already showed. The hub
numbers its spool itself and does not read `last_seq`. Once the PTY has closed, the channel is ending: an
ATTACH whose request finds that reader gone, or reaches it as it stops and is dropped, gets the
same `CHANNEL_NOT_FOUND` as one for a channel the agent no longer has, with its `request_id`. It
does not wait for the channel's workload to exit, and the hub never waits out its 5 s for it
(#777).

`request_id` is optional both ways. An agent older than it answers without one: the hub matches its
ATTACH_OK by `channel_id`, which only an ATTACH can produce, and an ATTACH such an agent refuses
goes unanswered until the hub stops waiting (5 s), when the hub answers its client from the spool
(§ 4.2). A hub older than it sends none, and is answered without one, as before.

### 3.4 INPUT (Hub → Agent)

```typescript
{
  type: "INPUT",
  channel_id: string,
  data: Uint8Array       // raw bytes
}
```

The agent queues each channel's INPUT and writes it to the PTY in order, apart from the connection's
other messages: a terminal that takes no input holds up nothing else (#740). A channel's queue holds at
most 1 MiB. An INPUT that would take it past that is dropped whole, and so is every INPUT to that channel
after it until its terminal has taken what is queued. The first one dropped is answered with
`ERROR { code: "INPUT_DROPPED", channel_id }`; the rest of that gap is dropped without one. The hub
relays each one to the clients attached to that channel as `INPUT_DROPPED` (§ 4.12), and the pane
says in its terminal that what was typed was dropped because the terminal is not taking input.

An agent that says `"input-modes"` writes each INPUT in the form its program asked for, from its own
screen model, whatever the client's terminal believes (#1012):

- **A paste** runs from an `ESC[200~` to the next `ESC[201~` in the same INPUT. Its markers are kept
  when the program set bracketed paste (`?2004`) and removed otherwise. Nothing inside it is
  rewritten. A marker without its pair in the INPUT is no paste, and is written as it is.
- **A cursor key outside a paste**, unmodified (`A`, `B`, `C`, `D`, Home `H`, End `F`), in either its
  CSI or its SS3 form, is written in SS3 form when the program set application cursor keys (`?1`) and
  in CSI form otherwise. A sequence with parameters, such as `ESC[1;5A`, is written as it is.
- Only whole sequences within one INPUT match: one split across two is written unchanged.

A paste larger than one INPUT goes as PASTE chunks to an agent that says `"paste-stream"` (§ 3.21).
An INPUT from a daemon connection that a newer connection of the same hub has displaced, still
waiting to be dispatched, is dropped: it would land inside a paste the new connection sends.

### 3.5 OUTPUT (Agent → Hub)

```typescript
{
  type: "OUTPUT",
  channel_id: string,
  seq: number,           // the last PTY read this frame carries, per run of the channel
  ts: string,            // ISO 8601
  data: Uint8Array       // raw terminal output (ANSI included)
}
```

`seq` counts the reads of the channel's current workload, from 1; a restart, which reuses the
channel id, starts again from 1. A frame merges several reads and carries the last one's, so seqs
can go unseen between two frames, and a read that held only stripped DSR queries carries none.
Output is sent only up to where xterm is between escape sequences and characters: the bytes of a
read after that wait, and go out with the read that ends their sequence, under its `seq`, so a read
whose bytes all wait carries none either. They wait for at most 64 KiB, then go out as they are.
When the PTY closes, what still waits goes out as one more read, with the next `seq` (#954).

**Batching:** Buffer 16ms or 4KB, whichever comes first, then flush. Any other frame about a
channel (CHANNEL_EXIT, TITLE_CHANGE, PROCESS_TITLE, CWD_CHANGE, BELL, NOTIFICATION, LOG) first
flushes that channel's buffered output, so none of its OUTPUT arrives after its CHANNEL_EXIT. So
does a snapshot reply, ATTACH_OK (§ 3.3) or SNAPSHOT_RES (§ 3.7): the reader puts it in this stream
behind the output its screen holds, and it goes uncharged (§ 2.1b) to the connection that asked, so
no OUTPUT it shows arrives after it (#931).

### 3.6 RESIZE (Hub → Agent)

```typescript
{ type: "RESIZE", channel_id: string, cols: number, rows: number }
```

Agent MUST resize both the PTY and the channel's `vt100` screen, so the next snapshot has the new size.

### 3.7 SNAPSHOT_REQ / SNAPSHOT_RES

```typescript
// Hub → Agent
{ type: "SNAPSHOT_REQ", channel_id: string }

// Agent → Hub
{
  type: "SNAPSHOT_RES",
  channel_id: string,
  snapshot: { serialized: string, cols: number, rows: number,
              cursor_x: number, cursor_y: number,
              alternate_screen?: boolean, input_modes?: string },  // as on ATTACH_OK (§ 3.3)
  last_seq: number
}
```

It comes in the channel's output stream as ATTACH_OK does (§ 3.3): after every OUTPUT its screen
holds, before every OUTPUT it does not, with `last_seq` the `seq` of the last read before it (#931,
#954).

### 3.8 CHANNEL_EXIT (Agent → Hub)

```typescript
{
  type: "CHANNEL_EXIT",
  channel_id: string,
  exit_code: number,
  signal?: string,       // "SIGTERM", "SIGKILL"
  screen?: { serialized: string, cols: number, rows: number,
             cursor_x: number, cursor_y: number,
             alternate_screen?: boolean, input_modes?: string }  // as on ATTACH_OK (§ 3.3)
}
```

`screen` is the terminal's final screen, from its `vt100` mirror after the last output of its PTY
(#933). The agent sends it when the terminal's program ended by itself: not for one the hub
destroyed (DESTROY), and not when `serialized` and `input_modes` together exceed 256 KiB, a bound
on the frame a daemon keeps for its hub while it is away (§ 2.1b). An older agent sends none.

The hub takes it before it records the end (§ 4.2, `last_output`): when the last output it would
answer with is complete and the screen's redraw still fits in its 128 KiB tail, it appends the
redraw to the terminal's stored output; otherwise it stores the screen as the terminal's newest
snapshot. The redraw is the whole screen as the scroll region, origin and insert modes off,
autowrap on and US ASCII in G0 to G3 with G0 shifted in (`ESC[r ESC[?6l ESC[4l ESC[?7h ESC(B
ESC)B ESC*B ESC+B SI`), then `serialized`, which starts by clearing the visible screen. A screen
whose JSON would exceed the 256 KiB a stored snapshot is sent at is not taken. Storing it never
stops the end from being recorded: a storage error is logged by its code, and the end goes on.

### 3.9 DESTROY (Hub → Agent)

```typescript
{ type: "DESTROY", channel_id: string }
```

The destroyed workload's CHANNEL_EXIT follows, unless a SPAWN under the id
started a workload first (§ 3.2, #1113).

### 3.10 HEARTBEAT

```typescript
{ type: "HEARTBEAT", ts: string }      // Hub → Agent
{ type: "HEARTBEAT_ACK", ts: string }  // Agent → Hub
```

An agent answers HEARTBEAT with HEARTBEAT_ACK. The hub sends none today, and judges no agent by
it: a remote host that stops answering is found by the SSH keepalive (SPEC.md § 5.5), and a local
daemon's connection ends when the daemon does.

### 3.11 ERROR

```typescript
{
  type: "ERROR",
  code: string,
  message: string,
  channel_id?: string,
  other_owner_channels?: number,  // OTHER_HUBS_HOLD_CHANNELS only (§ 3.17)
  request_id?: string             // on the ERROR that answers an ATTACH only: its request_id (§ 3.3)
}
```

Of the ERRORs that carry a `channel_id`, only one carrying an ATTACH's `request_id` answers a
request (§ 3.3). The others speak of that channel and answer nothing the hub waits on: the hub
relays `INPUT_DROPPED` to that channel's clients (§ 3.4) and does nothing with the rest.

### 3.12 TITLE_CHANGE (Agent → Hub)

Terminal title changed via OSC 0/2 escape sequence. Hub relays to all attached UI clients.

```typescript
{
  type: "TITLE_CHANGE",
  channel_id: string,
  title: string,          // sanitized by agent
  display_title?: string  // formatted version (e.g. with host prefix)
}
```

### 3.13 PROCESS_TITLE (Agent → Hub)

Foreground process name changed (polled from PTY PID). Hub relays to all attached UI clients.

```typescript
{
  type: "PROCESS_TITLE",
  channel_id: string,
  title: string,
  display_title?: string
}
```

### 3.14 BELL (Agent → Hub)

Terminal bell character (`\x07`) received. Hub relays to all attached UI clients.

```typescript
{ type: "BELL", channel_id: string }
```

### 3.15 NOTIFICATION (Agent → Hub)

OSC 9 desktop notification request. Hub relays to all attached UI clients.

```typescript
{
  type: "NOTIFICATION",
  channel_id: string,
  message: string
}
```

Only a plain `ESC ] 9 ; <message> ST` (or `BEL`) is a notification: `message` is everything after
`9;`, semicolons included. ConEmu's and Windows Terminal's OSC 9 sub-commands, a first parameter from
`1` to `12` (`9;4;<state>;<progress>` is progress, from winget or a prompt, `9;9;<dir>` the shell's
directory), are not, and raise nothing: `9;9` feeds CWD_CHANGE (§ 3.20) instead (#829). A sequence
split across two reads of the PTY is read whole.

### 3.16 AGENT_CHANNEL_STATE / CHANNEL_STATE_END (Daemon Reconnect)

Sent by the agent to the hub immediately after HELLO when reconnecting to a daemon that has existing channels. The agent enumerates all known channels (alive and dead), then signals the end of enumeration.

```typescript
// Agent → Hub (one per channel)
{
  type: "AGENT_CHANNEL_STATE",
  channel_id: string,
  title: string,
  pid: number,           // OS process ID of the PTY (0 if dead)
  alive: boolean         // true = PTY still running, false = exited
}

// Agent → Hub (signals end of enumeration)
{
  type: "CHANNEL_STATE_END",
  other_owner_channels: number    // channels other hubs hold on this daemon
}
```

The list holds only the channels of the connection's owner (§ 3.1b), sent
once the daemon has read the AUTH. What the owner's terminals sent while it had no connection comes
before it (§ 2.1b), so a hub may get OUTPUT or CHANNEL_EXIT before CHANNEL_STATE_END. Every channel in it is therefore this hub's, and one the hub does
not know — neither tracked nor recorded as alive, such as a SPAWN whose answer was lost — is its own
orphan: the hub sends it DESTROY, and logs how many once, at INFO. `other_owner_channels` counts the
channels of other owners. It is informational: the hub shows it with the host's session state
(§ 4.7) and never acts on those channels, which it cannot name anyway.

**Reconnect handshake flow (daemon mode):**
```
Hub connects to daemon UDS
  │
  Agent → Hub: HELLO { version, capabilities, ... }
  Hub → Agent: AUTH { token, hub_key }   (§ 3.1b)
  Agent → Hub: AGENT_CHANNEL_STATE { channel_id: "ch-1", title: "bash", pid: 4521, alive: true }
  Agent → Hub: AGENT_CHANNEL_STATE { channel_id: "ch-2", title: "vim", pid: 0, alive: false }
  Agent → Hub: CHANNEL_STATE_END
  │
  Hub: reconcileChannelState()
    ├─ ch-1 (alive) → adopt into session, re-attach, resume OUTPUT; notify UI
    │                 CHANNEL_STATE { status: "live" } if it was orphan, or if a client is
    │                 attached (it may have been answered from the spool, § 4.7)
    ├─ ch-2 (dead) → mark dead in DB, notify UI CHANNEL_STATE { status: "dead" }
    └─ one the hub does not know → DESTROY
  │
  Normal operation (SPAWN, INPUT, OUTPUT, etc.)
```

On a fresh daemon start (no prior channels), the agent sends HELLO followed immediately by CHANNEL_STATE_END (zero AGENT_CHANNEL_STATE messages).

**An answer speaks of the terminals as they were when it was asked** (#599). A remote daemon's
connection is the way to its host before its list arrives, so a pane can start a terminal meanwhile:
one brought back under its own id, or a new one. The list does not name it, and its SPAWN_OK can be
read before the list. So the hub notes when it asks — before the AUTH, and before each ATTACH — and
stamps each terminal with when its SPAWN_OK arrived. A list, or an ATTACH answered "channel not
found", judges only a terminal started before the question and not being started again right now;
anything else is its start's to answer for. The judgement is made as the answer arrives, before any
client can hear of an end it decides, so no pane can bring a terminal back before it has been judged.
An attach that waited for the host to be reached starts over once it has: that reconnect's own list
may have judged the terminal already, and asking the daemon about it again would only ask about one
already judged.

### 3.17 STOP (Hub → Agent, daemon mode)

```typescript
{ type: "STOP", force: boolean }
```

Asks the daemon at the other end of the hub's own connection to stop (#127). Without `force`, a
daemon that other owners still hold channels on refuses, and stops nothing:

```typescript
{
  type: "ERROR",
  code: "OTHER_HUBS_HOLD_CHANNELS",
  message: string,               // states the count in words too
  other_owner_channels: number   // how many channels other owners hold
}
```

`other_owner_channels` is absent on every other ERROR. The message starts with the count, e.g.
`2 terminals on this agent belong to other hubs; …`.

Otherwise the daemon shuts down as on SIGTERM, ending every channel it holds, and is recorded as a
stop that was asked for, under the same deadline. From the STOP on it refuses any new SPAWN, so no
terminal can start between the count and the teardown. A daemon that says `"stop-accepted"` first
answers on that connection, before its end of stream (#700):

```typescript
{ type: "STOP_ACCEPTED" }
```

Once the terminals are torn down it closes every hub connection, what each had queued going out
first; the shutdown waits for those writes, within one bound of 2 seconds for all connections
together. A STOP still queued on a connection that a newer one of the same hub displaced is
dropped, with no answer (#700). A stdio agent answers `ERROR { code: "INVALID_MESSAGE" }` and
keeps running: it ends when its input closes.

The hub's `requestDaemonStop` reads a close as the stop only for an agent that sent STOP_ACCEPTED
first, when it says `"stop-accepted"`; a close without it is `unconfirmed`, since the link may have
dropped before the daemon took the STOP, and is then handled as a dropped link. An agent that does
not say `"stop-accepted"`, any released before it existed, never sends it: its close is read as the
stop.
DISPLACED, a hub-issued close and a close while the hub is quitting are never confirmation. Replace's
response is defined in § 6.

Only terminals refuse a STOP without `force`: another hub connected there and holding none does not,
and its connection closes with the rest. The hub sends one by itself, never with `force`, to a daemon
older than itself (semver) that holds none of its channels (#805): local, or remote when reached as a
daemon. A refusal keeps that daemon, as does a STOP not confirmed, and the hub asks again only when one
of its channels there ends, when it reaches the daemon again, or before a SPAWN or a restart there.
Those wait for the stop, and go to the agent that replaces it. A version it has stopped on a host is
not stopped there again until the hub restarts (SPEC.md § 3.3).

The hub sends it to every daemon. It takes the count from the refusal's `other_owner_channels`
when that is a whole number of zero or more, and knows none otherwise. It never reads a count out
of the message. When no protocol
connection can carry the STOP, the hub runs the agent's own `--stop` instead: the out-of-band path,
which knows nothing of owners. See `POST /api/hosts/:id/agent/replace` (§ 6).

### 3.18 ENV_QUERY / ENV (`env-modes`)

```typescript
// Hub → Agent
{ type: "ENV_QUERY", request_id: string, mode: "inherit" | "minimal" }

// Agent → Hub
{
  type: "ENV",
  request_id: string,
  env: Record<string, string>,  // names kept as the agent has them
  os: string                    // "linux", "windows", "darwin"…: how the names compare
}
```

The variables a terminal would start with in `mode`, before any profile changes them: steps 1 to 3
of the environment a SPAWN builds (§ 3.2). Agent-wide, not scoped to the connection's owner
(§ 3.1b): it is what any hub could read by typing `env` in a terminal it opens there, and it is
asked over that hub's own authenticated connection. Stdio and daemon agents both answer it. The
values can be secrets: neither side stores or logs them, at any level. The hub sends it for
`GET /api/hosts/:id/agent-environment` (§ 6).

### 3.19 LOG (Agent → Hub)

```typescript
{
  type: "LOG",
  channel_id: string,   // empty when the line is about no channel, e.g. a SPAWN that failed
  level: string,        // "trace", "debug", "info", "warn" or "error"
  msg: string
}
```

A diagnostic about a channel: a SPAWN that failed, at `error`, or a PTY that closed, at `debug`.
The hub writes it to that channel's log when it keeps one, else to its own log under the channel's
id, and reads any other level as `info`. It never reaches a client.

### 3.20 CWD_CHANGE / CWD_QUERY (`cwd`)

```typescript
// Agent → Hub
{
  type: "CWD_CHANGE",
  channel_id: string,
  cwd: string | null,                       // always on the wire; null when unknown
  source: "shell" | "process" | "start",
  at_prompt?: boolean,                      // absent where it cannot be read (Windows)
  foreground?: string,                      // the program holding the terminal, when not the shell
  other_host?: string                       // the shell reported this host instead of a directory
}

// Hub → Agent
{ type: "CWD_QUERY", channel_id: string }
```

A terminal's working directory as it is now, not the one it started in (#834). Per terminal, the
agent keeps it and where it came from:

1. **`shell`**: the shell said so in its output: OSC 7 (`file://<host>/<path>`, percent-encoded),
   OSC 9;9 (`9;9;"<path>"`, quoted or not), OSC 633;P;Cwd= (VS Code's, with its `\\` and `\xHH`
   escapes) or OSC 1337;CurrentDir=, read across chunk boundaries. An OSC 7 whose host is neither
   empty, `localhost`, this host's name nor one whose first label is its name reports
   `cwd: null, other_host: <host>`: a session nested in the terminal, over ssh most often. On a
   Windows agent an OSC 7 path `/C:/x` is `C:\x`, and `//server/share/x`, a share as the
   PowerShell prompt of § 3.2 writes it after the host, is `\\server\share\x`. A report wins
   while the shell keeps reporting: until a process read finds the process directory moved since
   the first read after the report, or finds the shell back at its prompt when that read found a
   program holding the terminal (the program that made the report has ended).
2. **`process`**: read from the shell's process, without its help, every 2 s:
   - Linux: `/proc/<pid>/cwd` (a ` (deleted)` target is gone: `null`), and from `/proc/<pid>/stat`
     the process group and the terminal's foreground group. When they differ a program holds the
     terminal: `at_prompt: false`, `foreground` from `/proc/<tpgid>/comm`; when they are equal,
     `at_prompt: true`.
   - Windows: for `cmd.exe` only, the `CurrentDirectory` of its process parameters, read from its
     PEB (`NtQueryInformationProcess`, `ReadProcessMemory`), the 32-bit PEB for a WOW64 shell.
     `at_prompt` and `foreground` are not read.
   - PowerShell (`pwsh`, `powershell`, on either system) is never read: `Set-Location` leaves its
     process directory where it started, so the read would be wrong, not missing. Without a shell
     report it is `null`, never its start directory; its prompt can report it, with
     `report-directory.ps1` in `$PROFILE` or the launch profile's `report_directory` (§ 3.2, #839).
   - On a Windows agent only `cmd.exe` is read, so a `wsl.exe` terminal is never read either: its
     prompt reports the directory as a Windows path, `\\wsl.localhost\<distro>\…`, with OSC 9;9
     (see [the shell directory guide](CONFIG_REFERENCE.md#following-powershells-directory)).
     The web client disables Follow until a shell report arrives for a program the agent does
     not read, or until a directory is reported by an outdated remote agent. A `null` directory
     from a program the agent reads never disables Follow.
   - `null` when the process cannot tell: its directory deleted, a process the agent may not read
     (an elevated shell), a terminal that has ended.
3. **`start`**: the directory the agent started the terminal in, before any read, for a program
   the agent reads; for one it does not read, the first state is `cwd: null, source: "process"`.

The agent sends the first state as the terminal starts, after its SPAWN_OK, then a CWD_CHANGE
whenever any of its fields changes: a shell report at once, in the chunk that carried it (the last
report of a chunk), a process read within 2 s. It answers CWD_QUERY with a fresh read, sent whether
or not anything changed, down the channel's own pipeline like any other event (§ 2.1b), so it
reaches the hub's current connection. A CWD_QUERY about a channel the caller cannot see, or whose
reader is gone, is answered `ERROR { code: "CHANNEL_NOT_FOUND", channel_id }`, without a
`request_id`. Both kinds of agent send it, stdio and daemon.

The directory is user content, and so is a host name: neither is logged, at any level, on either
side. The agent logs a CWD_CHANGE at DEBUG with its channel, its source and whether the directory
is known; the hub at DEBUG the same way (`security-events.spec.ts`).

**What the hub does with it.** It keeps the last CWD_CHANGE per channel in memory, never in
`channels.cwd`, which stays the directory the terminal starts in, and forgets it when the terminal
ends. It relays each to the clients attached to the channel (§ 4.12), and gives the last in
ATTACH_OK (§ 4.2) and STATE_SYNC (§ 4.6) as `cwd`, `cwd_source`, `foreground` and `other_host`. When it adopts a
daemon's terminal it has heard nothing about, after a hub restart, it sends CWD_QUERY for it
(§ 3.16). `SessionManager.queryChannelCwd` asks for a fresh read, for the folder a listing of the
terminal's files opens at (`GET /api/channels/:id/files` without `path`, § 6, #832), which does not
use it yet: the first CWD_CHANGE for that channel after the question is its answer; it gives
`not-found` on that channel's `CHANNEL_NOT_FOUND`, and after 2 s, or when the host has no agent
connected, what was said last.

### 3.21 PASTE / PASTE_CANCEL / PASTE_ACK / PASTE_CLOSED (`paste-stream`)

```typescript
// Hub → Agent
{ type: "PASTE", channel_id: string, paste_id: number, seq: number, data: Uint8Array, last: boolean }
{ type: "PASTE_CANCEL", channel_id: string, paste_id: number }
// Agent → Hub
{ type: "PASTE_ACK", channel_id: string, paste_id: number, seq: number }
{ type: "PASTE_CLOSED", channel_id: string, paste_id: number,
  reason: "cancelled" | "superseded" | "out_of_order" | "overflow" | "unknown",
  written: number }  // the paste's data bytes written to the terminal
```

A paste (#1014) is its text, without markers, in chunks `seq` 0, 1, …, the last one `last: true`.
`paste_id` is the hub's, unique while it runs (§ 4.21). The agent:

- **opens** it at `seq` 0, closing any other paste the same connection has open on the channel
  (`superseded`); it decides
  then, from its screen model, whether the paste is bracketed (`?2004`), for both markers;
- **takes** a later chunk only as the next one of that connection's open paste: one out of order closes
  the paste (`out_of_order`); one for no open paste of the connection changes nothing and is answered
  `unknown`, unless that paste is closed and not yet finished, whose PASTE_CLOSED is then the answer; one that would take the channel's input queue (§ 3.4) past its bound closes it
  (`overflow`). A chunk is judged by the bound alone, never by INPUT's dropping;
- **writes** `ESC[200~` before the first chunk and `ESC[201~` after the last when bracketed, and the
  data unchanged; INPUT's adaptation is not applied to it;
- **acknowledges** each chunk once its PTY writer has accepted its last byte, the last chunk of a
  bracketed paste once the end marker has been accepted too: that PASTE_ACK is the final answer. On
  Windows "accepted" is the PTY crate's own queue, up to 65 writes of 4 KiB ahead of ConPTY;
- **closes** it on PASTE_CANCEL (`cancelled`), even after its last chunk until that is written, and
  when the connection that sent it ends or is displaced, with no frame then. Closing skips what is
  still queued of it, finishes a write already started, and, when its start marker went out, writes
  `ESC[201~` right after the last of it that did, before anything queued later. PASTE_CLOSED follows
  on the connection that sent it, while it is current.

PASTE and PASTE_CANCEL from a displaced connection are dropped and change no paste. The hub keeps at
most `PASTE_WINDOW_BYTES` (256 KiB) of a paste unacknowledged, through the pane (§ 4.21).

### 3.22 FILES_LIST / FILES_STAT / FILES_ENTRIES / FILES_ERR (`files`)

```typescript
// Hub → Agent
{ type: "FILES_LIST", request_id: string, path: string, hidden: boolean }
{ type: "FILES_STAT", request_id: string, path: string }
// Agent → Hub
{ type: "FILES_ENTRIES", request_id: string, entries: AgentFileEntry[], done: boolean }
{ type: "FILES_ERR", request_id: string, code: string, message: string }

type AgentFileEntry = {
  name: string,
  kind: "file" | "directory" | "symlink" | "other",   // as lstat says: a link is not followed
  size: number | null,       // bytes; null for a folder
  mtime_ms: number | null,   // last write, milliseconds since the epoch
  mode: number | null,       // Unix: st_mode whole (type bits and 0o7777); null on Windows
  attributes: number | null, // Windows: dwFileAttributes whole; null on Unix
  owner: string | null,
  group: string | null,
  link_target?: string,      // on a link, what it holds, when it can be read
  link_kind?: "file" | "directory" | "other" | "missing"  // on a link, what it leads to, followed
}
```

The host's files as its agent reads them (#1201), for the hub's files panel (§ 6, Host Files).
Agent-wide, not scoped to the connection's owner (§ 3.1b), as ENV_QUERY: any hub authenticated on
the agent may read what the account reads, as it could over SFTP. Stdio and daemon agents both
answer.

- **`path`** is absolute, as the hub normalises it (`C:\x`, `\\server\share\x`, `/x`). On a Windows
  agent `/` is the drives: FILES_LIST lists each letter `GetLogicalDrives` names whose root answers,
  as an entry `X:` (a folder, with its root's attributes, owner and group); FILES_STAT gives
  `{ name: "/", kind: "directory" }`, every other field `null`.
- **FILES_LIST** leaves out names starting with `.` unless `hidden`, and an entry whose own
  metadata cannot be read (gone meanwhile, or in a Unix folder readable without `x`). It is answered
  by one or more FILES_ENTRIES, the last one `done: true` (an empty folder: one frame,
  `entries: []`). A frame holds at most 1,000 entries and ends as soon as its entries' text (names,
  link targets, owners, groups) reaches 1 MiB. Or by one FILES_ERR before any FILES_ENTRIES; or,
  when the folder's read fails after some FILES_ENTRIES (the directory's iterator itself failing, a
  share dropping), by one FILES_ERR `FILE_ACCESS_FAILED` in place of `done: true`.
- **FILES_STAT** is answered by one FILES_ENTRIES of one entry, `done: true`, or by one FILES_ERR.
- **FILES_ERR `code`**, from the failure of opening the folder (list) or of `lstat` (stat):
  `NOT_FOUND`, `NOT_A_DIRECTORY`, `PERMISSION_DENIED`, else `FILE_ACCESS_FAILED`. `message` is the
  system's text, which names no path.
- **Owner and group.** Unix: the names of `st_uid` and `st_gid` (`getpwuid_r`, `getgrgid_r`, through
  NSS: files, sssd, LDAP), the decimal id when the system has no name, as `ls -l` prints it.
  Windows: the owner and primary group of the entry's own security descriptor (a link's own, not
  its target's), as `Get-Acl` reads them, named `DOMAIN\name`, the `S-1-…` string when the system
  has no name; both `null` when the descriptor cannot be read (access denied, a file system without
  security). Names, and their absence, are cached agent-wide for 5 minutes (at most 4,096; the
  cache is emptied when full): a name may be up to 5 minutes old.
- **Names** are converted to UTF-8, U+FFFD standing for what is not, as the hub's other ways read
  them.
- **Off the dispatch loop.** The agent answers on a blocking thread, at most 4 file requests at a
  time agent-wide; the others wait without holding up the connection. A request keeps at most 2
  frames waiting for the connection's writer, and its permit until its last frame is written: the
  file requests leave at most 8 frames queued. Nothing cancels a request: one the hub gave up on
  runs to its end, and the hub ignores its frames.
- **Logs.** A path, a name, an owner or a group is the user's: the agent logs a request by its type
  alone, and its answer by counts (frames, entries), at `debug`.

### 3.23 LOG_DETAIL (Hub → Agent, `log-detail`)

```typescript
{ type: "LOG_DETAIL", level: "debug" | "trace", remaining_ms: number }
{ type: "LOG_DETAIL", level: "off" }
```

Turns the agent's detailed logging on or off while it runs, its terminals untouched (#1339). What it
then writes, and where, is in STORAGE.md § 12.2. Which machines are on, and until when, is in SPEC.md
§ 6.2.

- **When the hub sends it.** Once it accepts a connection for use, `off` included, and for a daemon
  after it asked what the daemon holds; at each change; and at least every minute while the machine is
  on, with the time left. It waits until the connection has taken everything given to it before, and
  then sends the state of that moment alone. An agent that does not say `"log-detail"` is sent
  nothing.

- **Values.** `remaining_ms` is a whole number from 1 to 86,400,000 (24 hours). Anything else, a
  field this message does not have included, gets `ERROR { code: "INVALID_MESSAGE" }` and changes
  nothing. A valid one has no answer. Before AUTH, a daemon refuses it as any other message
  (§ 3.1b).
- **A wish per hub.** The agent keeps the last one of each hub: the owner AUTH names, or, on stdio,
  its only connection. It holds until that hub says `off`, or until `remaining_ms` have passed since
  the agent took it, whether the hub is still connected or not. That time runs on while the computer
  sleeps, and setting the clock does not move it. Wishes end with the process.
- **The most detailed wish in force** decides the level the agent records at. Recording starts when
  there was none, and ends when none is left.
- **A replaced connection.** Only the connection in force for a hub changes its wish: a LOG_DETAIL
  of one that a newer connection of the same hub replaced is dropped.

## 4. Message Types — Hub ↔ UI (WS)

### 4.1 AUTH

```typescript
// UI → Hub (must be first message)
{ type: "AUTH", token: string, window_id?: string }

// Hub → UI
{ type: "AUTH_OK", client_id: string, echoes_spawn_request_id?: true }
{ type: "AUTH_FAIL", message: string }
```

`echoes_spawn_request_id` says that this hub echoes a SPAWN's `request_id` in everything that
answers it (§ 4.4, #777). A hub older than it leaves it out.

`window_id` is a ULID naming the window the socket belongs to (#846): the same across the window's
reloads and reconnections, never the same in two windows. Every socket gets a new `client_id`, so
this is what tells the hub that a write lock's holder has come back (§ 4.5), and that is all the hub
uses it for. It reads it under the token the socket authenticated with: two windows sharing a token
are two windows, and the same id under another token is another window. One that is not a ULID is
ignored, as is its absence from a client older than this; the socket is accepted all the same.

The web keeps it in sessionStorage, which a reload keeps and a new window starts without. A
duplicated tab copies sessionStorage, so the page takes the id out of it as it starts and puts it
back only as it goes (`pagehide`): a tab duplicated meanwhile finds none, and draws its own.

A first frame that is not AUTH is also answered `AUTH_FAIL`, and the socket closed. A socket that
sends no AUTH within 10 s is closed with code `4001`, reason `AUTH_TIMEOUT`.

The hub bounds the size of the messages it takes from a UI, fragments put together:

| When | Limit | Past it |
|------|-------|---------|
| Before AUTH succeeds, one complete message | 4 KiB | Not decoded: the socket is closed with `1009` (Message Too Big), reason `MESSAGE_TOO_LARGE` |
| Before AUTH succeeds, everything the connection sent, complete or not | 64 KiB | The connection is dropped |
| Any message | 100 MiB | The socket is closed with `1009`, as soon as the message states that size |

None of these limits sends `AUTH_FAIL`, which is a verdict on the token. After each read, the hub
first handles the messages it completes, as usual, then checks the 64 KiB if the connection is still
unauthenticated; a socket already being closed may have been sent its close code before. The largest message a client sends
is a TRANSFER_START (§ 4.19), which names every item of an upload. On a hub without authentication,
which only tests run, the last limit alone applies. The desktop app relays its window's messages under
that same limit, in each direction, and closes the connection past it.

`AUTH_FAIL` is a verdict on the token: a client that receives it discards the token and pairs
again. When the hub cannot read its token store it has no verdict, so it sends no `AUTH_FAIL` and
closes the socket with code `1013` (Try Again Later), reason `AUTH_UNAVAILABLE`. The client keeps
its token and reconnects.

`AUTH_OK` is not the last check. The hub checks the token again before it acts on each later frame
the client sends. If the token no longer validates because it was revoked, has expired or was swept
by a restart, the hub drops the frame and closes the socket with `1008` (Policy Violation), reason
`AUTH_REVOKED`. A client that reconnects then gets `AUTH_FAIL`. If the store cannot answer, the
socket closes with `1013` as above. Revoking a token through `DELETE /api/auth/tokens/:id` closes
the sockets it authenticated at once, without waiting for their next frame. Output the hub pushes is
not re-checked, so an idle socket whose token merely expires keeps receiving it until the client
sends a frame or disconnects.

**One connection per window.** An AUTH may name its window (`window_id`, § 4.5). When a window signs in,
the hub ends the connection that the same token and the same window had before, on either listener: it
releases what that one held, then closes it with `1000`, reason `REPLACED`, without DISCONNECTED. The
window thus finds its write locks kept for it, and may resume its uploads; one that the former
connection was itself taking up at that moment is refused with `NOT_THE_SENDER` until that ends. An
AUTH that names no window, or not as a ULID, ends nothing. A page that receives `REPLACED` on the
connection it uses shared its id with another page, which now has the locks: it draws a new id, and
signs in as another window.

**Pings of the remote access.** The hub pings every WebSocket that signed in through the remote access
(SECURITY.md § 2.4), 30 s after its sign-in and every 30 s from then on. When nothing at all came from
it since the ping before the last, the hub drops the connection instead of pinging again, without a
close frame: 90 s after the sign-in when it never answered; otherwise between 60 and 90 s after what it
sent last, an answer or a message. An answer to a ping is not a use of the token. A browser answers by itself. WebSockets of the first listener are not pinged.

**DISCONNECTED.** Someone disconnected this device from the list of devices (#96):

```typescript
// Hub → UI (once authenticated)
{ type: "DISCONNECTED" }
```

`POST /api/auth/tokens/:id/disconnect` sends it to every socket the token authenticated, releases
what each holds, a write lock as for any window that leaves (§ 4.5), then closes it with `1000`
(Normal Closure), reason `DISCONNECTED`. The token is not revoked and the terminals keep running. A
client that receives it does not reconnect by itself: neither its retry, nor a terminal that opens,
nor a page that would reload for an update. The web client says that the device was disconnected and
offers "Reconnect", which loads the page again. A socket that ends without this message is a lost
connection, dialed again as usual.

A first frame that is not an object with a string `type` is answered as one that is not AUTH, and
an AUTH whose `token` is not a string as an unknown token: `AUTH_FAIL` and the socket closed. If
the hub fails while handling a frame, it closes that socket alone with `1011` (Internal Error),
reason `INTERNAL_ERROR`; the client may reconnect.

### 4.2 ATTACH / ATTACH_OK / DETACH

```typescript
// UI → Hub
{ type: "ATTACH", channel_id: string }

// Hub → UI
{
  type: "ATTACH_OK",
  channel_id: string,
  snapshot: { serialized, cols, rows, cursor_x, cursor_y,
              alternate_screen?, input_modes? } | null,  // the agent's, as § 3.3 has it
  tail: Uint8Array[],          // output since last snapshot
  write_lock_holder: string | null,
  cached: boolean,             // true = from local cache, agent unreachable
  truncated?: true,            // a snapshot or output was not sent (rules below)
  dynamic_title?: string,      // the title the terminal set (OSC 0/2), when it set one
  process_title?: string,      // its foreground process, when known
  display_title: string,       // the title a tab shows
  cols: number,                // the terminal's size: its PTY's (§ 4.3, #831)
  rows: number,
  // Its working directory as the agent last said it (§ 3.20), null when unknown. Absent, with
  // cwd_source, until the agent has said it, and once the terminal has ended.
  cwd?: string | null,
  cwd_source?: "shell" | "process" | "start",
  foreground?: string,         // the program holding the terminal, when not the shell
  other_host?: string,         // the host reported by a nested session
  files_panel: { open: boolean }, // whether the writer's files panel is open on it (§ 4.20, #838)
  // Whether the agent that takes this terminal's input now says "input-modes" (§ 3.1), read when the
  // answer is sent, from the connected agent INPUT goes to, never from a stored snapshot (#1012).
  adapts_input: boolean,
  // Whether that agent says "paste-stream" (§ 3.1), read the same way: the pane streams its
  // pastes as PASTE chunks (§ 4.21, #1014).
  streams_paste: boolean
}

// UI → Hub
{ type: "DETACH", channel_id: string }
```

An ATTACH on a terminal that has ended is answered `ERROR { code: "CHANNEL_DEAD", channel_id,
last_output }`, whether the hub still holds it in memory or only in meta.db, and whether its host is
connected or not. One the hub has no record of is answered `CHANNEL_NOT_FOUND`, without
`last_output`. An ATTACH never starts a terminal, attaches nobody to an ended one and takes no write
lock: bringing an ended one back is a SPAWN that names it, which is the user's Restart (#559).

```typescript
// on ERROR CHANNEL_DEAD answering an ATTACH only; absent from a hub older than #932
end_id?: string,        // the end it is about, as CHANNEL_STATE names it (§ 4.7); absent for an end recorded before end ids
exit_code?: number,     // that end's exit code, when it has one
end_reason?: "killed" | "stopped" | "ssh_daemon_lost" | "ssh_daemon_detached",  // as on CHANNEL_STATE (§ 4.7)

// on ERROR CHANNEL_DEAD answering an ATTACH only (#927); absent from a hub older than that
last_output: {
  snapshot: { serialized, cols, rows, cursor_x, cursor_y } | null,
  tail: Uint8Array[],   // the output after the snapshot, as one element; [] when none is sent
  truncated?: true,     // a snapshot or output was not sent (rules below)
  cols: number,         // the size meta.db last recorded; the spool keeps no resize, so output before one is drawn at this size
  rows: number
}
```

`last_output` is what the terminal last printed, as far as spool.db still holds it: the newest
snapshot and the output stored after it, or, with no snapshot, the whole stream from its first seq.
For an end whose CHANNEL_EXIT carried the final screen (§ 3.8), that output ends on the screen's
redraw, or the screen is the snapshot and nothing follows it.
Only output that continues where it starts is sent, since a piece of a terminal stream drawn on a
screen it was not written for shows something wrong without saying so:

- a snapshot whose following output starts after a gap (the GC took its start) is sent alone, with
  `truncated`;
- output with no snapshot whose stream lost its start, or after a snapshot that does not parse, is
  not sent, and neither is `truncated`;
- a channel the GC emptied, or one that printed nothing, has `snapshot: null` and `tail: []`;
- a spool the hub cannot read leaves `last_output` out: the refusal goes as an older hub's.

The tail is sent when it totals at most 128 KiB, else `tail: []` and `truncated`. A snapshot stored above 256 KiB is not sent (`snapshot: null`, `truncated`): the
answer stays under 512 KiB. The pane draws it at `cols` ×
`rows` under its exit card, read-only.

A cached ATTACH_OK (`cached: true`: the agent is gone, or did not answer the hub's ATTACH) carries
the same as `last_output`, read under the same rules, with one difference: with no snapshot stored it
carries nothing (`snapshot: null`, `tail: []`, no `truncated`), not the stream from its first seq,
since a pane keeps the screen it shows when an ATTACH_OK has no snapshot. Its output after the
snapshot includes what the hub had received and not yet stored.

Each wait for SSH recovery or an inventory already in progress is limited to six seconds. The
agent has up to five seconds to answer. All waits share an eleven-second limit at the hub. The
pane waits up to twelve seconds for the reply, including time on the wire.

The answer is what a pane shows, and a pane attaches again whenever its socket is replaced: an
ATTACH_OK from the terminal leaves it uncovered, one with `cached: true` shows it is not connected,
and `CHANNEL_DEAD` shows it has ended, whatever the pane showed before.

**What the pane does with them (#1012).**

- **An ATTACH_OK that replaces the screen** (any attach but a Reconnect or Restart over a screen the
  pane kept): after the reset, the pane writes `ESC[?1049h` when `alternate_screen` is true, then
  `serialized`, then `input_modes`, then the tail, so a mode the tail sets wins. An attach that keeps
  the screen writes none of it, except over a screen that missed output (#1010): answered from
  memory, or its host disconnected by its user, a live ATTACH_OK replaces it all the same, its
  scrollback with it; an answer from memory still keeps it. The reset is then written as RIS, after
  the output the pane received while it waited.
- **No focus report from a replay:** a focus report xterm makes for the `?1004h` of a replay is not
  sent.
- **An ended terminal's last output** (`last_output`) applies neither field.
- **A newer end (#932).** A pane keeps the `end_id` of the ending its screen holds: the end it saw
  live (CHANNEL_STATE `dead`), or the one whose `last_output` it drew. It keeps it through a Restart
  over that screen and a cached ATTACH_OK that leaves the screen, and drops it when an answer
  replaces the screen or the pane's terminal changes. A CHANNEL_DEAD naming another `end_id` than
  that one, both present, resets the screen and draws its `last_output`, or nothing, whatever the
  attach kept, and the pane answers it as an end found, forgetting what it held about the earlier
  one. Whichever pane asked, the window takes the answer's end, its `exit_code` and `end_reason`
  (removed when absent), wherever it keeps a channel's end, when the `end_id` differs from the one
  it last heard. An answer or an ending without an `end_id` keeps the screen as before.
- **While `adapts_input` is true** for the terminal it shows, from the ATTACH_OK or SPAWN_OK that bound
  it:
  - the pane brackets every paste itself: its text without any paste marker (removed until none is
    left), line breaks as `\r`, between `ESC[200~` and `ESC[201~`, in one INPUT;
  - a paste whose bracketed form is over 65,536 bytes is refused with a notice;
  - xterm pastes nothing of its own.
- **While `streams_paste` is true,** the pane streams every paste instead (§ 4.21).
- **Otherwise,** xterm pastes as it always did.

### 4.3 INPUT / OUTPUT / RESIZE / CHANNEL_SIZE

Same as agent messages (section 3.4–3.6).
Hub verifies write-lock on INPUT. Rejects with ERROR (`WRITE_LOCK_DENIED`) if not holder.

```typescript
// Hub → every client attached to the channel: its PTY's size changed
{ type: "CHANNEL_SIZE", channel_id: string, cols: number, rows: number }
```

A terminal has one size, its PTY's, and one client decides it: the one holding its write lock
(§ 4.5, #831). The hub passes that client's RESIZE on to the agent and stores the size in meta.db.
It drops a RESIZE from any other client without an answer: every client resizes its own pane, a
reader beside the writer or a second device, and that is not an error. While nobody holds the lock,
nobody decides, and the size stays as it is until a client takes the lock and sends its own. That
includes the grace the hub keeps for a holder that left (§ 4.5, #846): a writer that reloads comes
back to the size it left.

Whenever the size changes, the hub sends `CHANNEL_SIZE` to every client attached to the channel, the
one that asked included, before any output the program draws for the new size. A client attaching
reads the current size in `ATTACH_OK` (§ 4.2); a hub restarted takes it from meta.db. A hub older
than this sends neither, and takes every client's RESIZE.

The client that decides fits the terminal to its pane and sends its size whenever that changes, and
once more when it takes the lock. Every other client draws the terminal at the size the hub gives,
and sends no RESIZE. The web draws it top-left in its pane, on a neutral ground, and lets a pane
smaller than that scroll rather than scaling the text.

### 4.4 SPAWN / SPAWN_OK

```typescript
// UI → Hub
{
  type: "SPAWN",
  host_id: string,
  request_id?: string, // a ULID naming this SPAWN, echoed in what answers it (below)
  shell?: string,     // default: the launch profile's (below), else none: the agent's default (§ 3.2)
  args?: string[],    // default: the launch profile's
  cwd?: string,       // default: the launch profile's, else none: the agent starts the shell in its user's home (§ 3.2)
  env?: Record<string, string>,  // set over the scopes' and the launch profile's (max 256 entries)
  cols?: number,      // 1 to 500; default 80
  rows?: number,      // 1 to 500; default 24
  launch_profile_id?: string,  // the launch profile to start; the request's own fields win. With neither
                               // it nor `shell`: the host's default profile (below, #802)
  direct_process?: boolean,    // default: the launch profile's `mode` is `process`
  elevated?: boolean, // default: the launch profile's; ignored on an SSH host
  group_id?: string,  // optional channel group to place new channel in
  reuse_channel_id?: string,  // bring this ended terminal back under its own id (Restart)
  automatic?: boolean,  // nobody asked for it: "When a terminal ends", or its host's return (#648)
  local_only?: boolean, // a folder from File Explorer (#1236): refused unless the host is local; default false
  explorer_profile?: boolean // true for a named File Explorer profile (#1237); defaults to false
}

// Hub → UI
{ type: "SPAWN_OK", channel_id: string, host_id: string, session_id: string, request_id?: string,
  adapts_input: boolean, streams_paste: boolean }  // as on ATTACH_OK (§ 4.2)
```

With `explorer_profile: true`, the hub requires `local_only: true`, a launch profile ID eligible on
the requested local host and an Explorer drive-letter directory. This request cannot supply
`shell`, `args`, `env`, `direct_process`, `elevated` or `reuse_channel_id`. The chosen directory is
the initial working directory. When the exact profile cannot be resolved the hub refuses the
request and echoes its `request_id`. The unnamed Explorer action uses the ordinary SPAWN rules.

An ordinary SPAWN that names neither `shell` nor a launch profile, as the `+` button, the host picker and an
empty pane send it, starts the host's **default profile**, as one naming it would: its shell,
arguments, directory, environment, mode and elevation, and the channel records it as its
`launch_profile_id`. It is the first profile `GET /api/hosts/:id/profiles` lists, the ✓ of the
profile menu and what Ctrl+Shift+1 starts: the one the user chose (Edit Host's Default Shell, or
Settings › Profiles), else the one the hub marked for the default shell its agent reports (§ 3.1).
A host with none marked starts its first profile; one with no profile at all, none, and its agent
starts its own default. The local host is no exception: its agent's HELLO marks its default as an
SSH host's does (#802).

A SPAWN with `reuse_channel_id` that names no launch profile, as a window's Restart of an ended
terminal sends it, starts that terminal as `POST /api/channels/:id/restart` does (#858): the
environment and `report_directory` of the launch profile it was started from, as the profile says
them now, and its own shell, arguments, directory, size, mode and elevation, the last with the
method it was elevated with, as its row records them. The fields the request names win as ever; one
that names a shell names its arguments with it, none meaning none. The row then records the start
as it was made, what the request named included: its shell, arguments, directory, size, mode,
elevation and launch profile, so the next restart, from a window or the hub, starts the terminal
the same. An environment the request names applies to that start only. A terminal with no profile,
or whose profile was deleted, gets no profile's environment, and keeps its mode and elevation all
the same; it starts the host's default profile only when neither the request nor the terminal names
a shell, with the arguments and directory the terminal has of its own, if any, in place of the
profile's (#1497).

A SPAWN with `local_only: true` carries this computer's path, a folder File Explorer asked to
open (#1236): the hub refuses it with `INVALID_INPUT` ("This folder can only open on this
computer's local host."), under its `request_id`, when the host is not of type `local` or does not
exist, before any session is acquired or agent reached. Absent or false, it changes nothing.

A SPAWN that names itself with `request_id` gets it back in the SPAWN_OK and in every ERROR that
answers it, the refusal of a field it carries included, and in nothing else (#777). A window's
socket carries every ERROR the hub has for it: another pane's ATTACH refused, a write lock denied,
an input refused. Most name no host, and only the id tells the SPAWN's answer from them. A
`request_id` that is not a ULID is refused with `INVALID_INPUT`, without it.

`request_id` is optional both ways. A client that sends none is answered without one, as before.
A client of a hub whose `AUTH_OK` says `echoes_spawn_request_id` takes an answer as its SPAWN's
only if it carries that SPAWN's id. One of an older hub, which names no answer, matches them as
before: an answer naming another host, or another terminal than the one it brings back, is not
its own, and the first other one is. The web sends one with every SPAWN.

A SPAWN with `reuse_channel_id` is refused with `ERROR { code: "CHANNEL_NOT_REUSABLE",
channel_id }`, and starts nothing, when that terminal is not one this hub knows, belongs to
another host, only shows saved output after an SSH daemon migration, is still running, or is
already starting: another SPAWN naming it, or a
`POST /api/channels/:id/restart`, was accepted and has not had its answer yet. The id is claimed
as the SPAWN is accepted, with no await between the check and the claim, and released once the
hub has the agent's answer, by which time the terminal is live or did not start. Two windows
following "When a terminal ends" over the same terminal therefore start it once (#592).

While claimed, its row stays: neither `DELETE /api/channels/:id` nor `DELETE /api/channels/dead`
(nor `/dead/named`) deletes it (§ 6, #1118). Should the row be gone all the same when the agent answers `SPAWN_OK`,
the hub sends the agent `DESTROY` for it and the window `ERROR { code: "CHANNEL_NOT_REUSABLE",
channel_id }`, and announces nothing: a terminal with no row is one no window can list.

A SPAWN, new or with `reuse_channel_id`, whose host is away is refused with
`ERROR { code: "HOST_UNREACHABLE", host_id, host_status, channel_id? }` (#605). `channel_id`
names the terminal being brought back, and is absent for a new one. It says nothing about the
terminal: started again once the host is back, it may well run. Two cases:

- **At once**, starting nothing, when the hub lost that host and is reaching for it again: its
  connection dropped, and a reconnect is scheduled or under way. `host_status` is
  `"disconnected"`. The next attempt is the reconnect's; the SPAWN neither opens a second
  connection beside it nor waits out a host that does not answer. A host the hub is not
  reaching for, a first terminal there or one whose reconnect gave up, is still connected by the
  SPAWN itself, and a local host's agent still started by it.
- **After the agent's ten seconds**, when the connection the SPAWN went over went down
  meanwhile: `host_status` is what the host's session is then, `"disconnected"` while the hub
  reaches for it again, or `"active"` when it came back over another connection. A SPAWN left
  unanswered over a connection that is still up is the terminal's failure, `SPAWN_FAILED`, as
  before, and so is one whose host the hub has stopped reaching for.

A client waits for that host's `SESSION_STATE` to say it is `active` (or `detached`) again,
rather than show a failure (§ 4.14). Its own deadline for a SPAWN is longer than the hub's ten
seconds, so that it hears the hub's answer.

A SPAWN on an SSH host with no live agent waits while the hub connects that host, first terminal
or follower of a connection already under way. The hub says so once per such SPAWN, before the
connection's first wait, with its `request_id` as on the SPAWN's other answers (#1034):

```typescript
{ type: "HOST_CONNECTING", host_id: string, request_id?: string }
```

Each wait of that connection has its own bound: the jump's connection and its channel to the
host, the SSH server up to authentication, reaching the agent (its command, or the whole attach
to a daemon), and the agent's HELLO. A host's `connect_timeout_seconds` (§ 6), else a
`ConnectTimeout` of 20 s or more that `~/.ssh/config` gives its alias and then its hostname, sets
each of them, the daemon's socket retries stopping 15 s short; without one they are the hub's own
(20 s, 20 s, 5 s or 15 s on Windows, and no bound on a jump's channel). A connection may dial more
than once, after a host key or a password asked again. Every SPAWN told HOST_CONNECTING gets its
SPAWN_OK or an ERROR, a connection its user cancelled (`POST /api/hosts/:id/disconnect`)
included. The web then waits for that answer instead of its own 15 s, up to 30 minutes for a hub
that stopped answering with its socket open, which a prompt shown meanwhile extends to its own
5 minutes when that ends later; a socket that closes ends the wait at once. A client that does not
know the message ignores it.

A host its user disconnected (`POST /api/hosts/:id/disconnect`, § 6, #648) is not connected
again by a start nobody asked for. A SPAWN with `automatic: true` on it is refused at once with
the same `HOST_UNREACHABLE`, `host_status` being its session's status, or `"closed"` when it has
none; its pane waits for the host as above, and starts its terminal once someone connects it.
Any other SPAWN on it, a new terminal or a Restart someone pressed, is that person acting on the
host: the hub stops holding back, and connects it as for a first terminal. The web sends
`automatic: true` for a terminal brought back by "When a terminal ends", by a choice made on
another pane's overlay, or by its host's return; `automatic` changes nothing on any other host.

### 4.5 Write-Lock Messages

```typescript
{ type: "WRITE_CLAIM",    channel_id: string }
{ type: "WRITE_RELEASE",  channel_id: string }
{ type: "WRITE_FORCE",    channel_id: string }

// Hub → current writer: someone requests
{ type: "WRITE_REQUEST",  channel_id: string, from_client_id: string }

// Writer → Hub: response
{ type: "WRITE_GRANT",    channel_id: string, to_client_id: string }
{ type: "WRITE_DENY",     channel_id: string, to_client_id: string }

// Hub → previous writer: lock taken away
{ type: "WRITE_REVOKED",  channel_id: string }

// Hub → ALL on channel: lock state broadcast
{ type: "WRITE_LOCK",     channel_id: string, holder: string | null, reserved?: true }
```

The holder also decides the terminal's size (§ 4.3): taking the lock makes a client's pane the one
the PTY is sized to. It alone says whether the writer's files panel is open on the terminal
(§ 4.20), and taking the lock makes its window's panel the one the readers follow.

**A holder that leaves is waited for** (#846). When the socket holding a lock closes, as a reload or
a dropped connection closes it, and its AUTH named a window (§ 4.1), the hub keeps the lock for that
window for 10 s instead of handing it on. Meanwhile nobody holds it: the hub refuses every client's
INPUT (`WRITE_LOCK_DENIED`) and applies nobody's RESIZE. It tells every client attached
`WRITE_LOCK { holder: null, reserved: true }`, and a client attaching meanwhile the same; that one
is not given the lock for being the first. The web shows "Writer reconnecting". The wait ends in one
of three ways:

- **The window attaches to the terminal again**, on its new socket: it holds the lock again
  (`WRITE_LOCK { holder: <its new client_id> }`), and its pane sends its fit as any new holder's
  does (§ 4.3). The size is the one it left, nobody having changed it.
- **A client sends WRITE_CLAIM or WRITE_FORCE**: the lock is free, so it is granted at once, with no
  WRITE_REQUEST and no WRITE_REVOKED, and the window coming back later reads.
- **Nobody comes back within the grace**: the lock is free (`WRITE_LOCK { holder: null }`) and goes
  to the one client left attached, when there is exactly one, as any freed lock does.

Each terminal waits on its own: a window that comes back to other terminals leaves those it does not
attach to for the third case. A window already back on another socket when its old one is seen to
close has the lock at once. A holder that sent DETACH or WRITE_RELEASE, or whose AUTH named no
window, is not waited for. A hub stopping ends every wait; a hub restarted knows no holder, and the
first client attaching to each terminal takes its lock, as before.

Ten seconds covers a reload, the desktop's own after Tauri's IPC fallback (#823) included, which
takes the page a second or two to attach its panes again, and the web's first three reconnect
attempts, 1, 3 and 7 s after a drop. It is also how long the one client left waits, when nobody
comes back, before it is handed the lock; it can take it at once instead.

### 4.6 STATE_SYNC (Hub → UI)

Sent immediately after `AUTH_OK`. Full snapshot of all active sessions and channels so the UI can hydrate without polling.

```typescript
{
  type: "STATE_SYNC",
  sessions: Array<{
    session_id: string,
    host_id: string,
    status: "starting" | "active" | "detached" | "disconnected" | "closed",
    outdated_agent?: { running: string, expected: string },  // as in SESSION_STATE
    other_owner_channels?: number,                            // as in SESSION_STATE
    connected_through_remote_daemon?: boolean,                 // as in SESSION_STATE
    sftp_unavailable?: true,                                   // as in SESSION_STATE
    socket_forwarding_refused?: true,                          // as in SESSION_STATE
    remote_daemon_unavailable?: string                         // as in SESSION_STATE
  }>,
  channels: Array<{
    channel_id: string,
    session_id: string,
    status: "born" | "live" | "orphan" | "dead",
    exit_code?: number,
    display_title?: string,
    // Only on a "dead" entry, as on CHANNEL_STATE (§ 4.7).
    end_reason?: "killed" | "ssh_daemon_detached",
    // As in ATTACH_OK (§ 4.2, § 3.20): on an entry that has not ended, once its agent said it.
    cwd?: string | null,
    cwd_source?: "shell" | "process" | "start",
    foreground?: string,
    other_host?: string,
    // As in ATTACH_OK (§ 4.20, #838): on an entry that has not ended.
    files_panel?: { open: boolean }
  }>,
  // The hosts their user disconnected (#648), with a session or without one: a host
  // whose connection ran its terminals has none left. Absent when there are none.
  user_disconnected_hosts?: string[],
  // The uploads the hub holds as interrupted (§ 4.19, #860): a restart's, a window's that
  // left, a connection's closed on purpose. Absent when there are none.
  transfers?: Array<{
    transfer_id: string, channel_id: string, host_id: string,
    dir: string,                    // normalised for the host
    state: "interrupted",
    reason?: "needs_passphrase" | "needs_password" | "host_key_not_accepted" | "host_unreachable",
    totals: { files, bytes, acked, states },
    updated_at: string,             // ISO 8601; discarded 7 days after
    // The window it is listed to authenticated with the credential that started it (#837): only
    // such a window holds the files, and may resume it. Without auth, every window does.
    from_this_device: boolean,
    // Otherwise, that credential's label (GET /api/auth/tokens), when it has one.
    device_label?: string
  }>
}
```

`channels` lists every channel the hub holds that has not ended. It also lists retained
dead channels with `end_reason: "killed"` or `"ssh_daemon_detached"`, read from meta.db
(STORAGE.md § 3.4). A window that missed the live event learns why the terminal ended.
It preserves detached panes with their saved output and lets neither kind restart
automatically. A pane that finds a terminal stopped with its agent or the hub follows
its setting and can read the reason from the channel list. Any other channel absent
from `channels` has ended or is unknown.

### 4.7 State Notifications

```typescript
{
  type: "SESSION_STATE",
  // StateBroadcaster.agentStatusOn: true only for a connected SshAgent using a daemon.
  // Absent after release, which re-announces the session. Adopting a daemon connection
  // re-announces it when the session is already active; otherwise the next publication
  // carries it.
  connected_through_remote_daemon?: boolean,
  session_id: string,
  host_id: string,
  status: "starting" | "active" | "detached" | "disconnected" | "closed",
  // Only when the agent serving the host is older than the version this hub carries
  // (#456); a newer one, or one whose version is not semver, is not reported (#809).
  // It is replaced once it holds none of this hub's channels, unless other hubs
  // hold some there (§ 3.17, #805): its SESSION_STATE then says it no more.
  outdated_agent?: { running: string, expected: string },
  // Only when other hubs hold channels on that agent, as its CHANNEL_STATE_END said
  // (§ 3.16, #127). Informational: replacing the agent would end them too. Sent
  // again with the same status once the count is known.
  other_owner_channels?: number,
  // Only when the SSH server the host's connection reached refused the SFTP
  // subsystem, which the hub asks once per connection, as soon as it is up (#722).
  // A note, not an error: the hub sends its agent over an exec channel there
  // (SPEC.md § 3.5). Said from the first SESSION_STATE of that connection, and
  // absent once another connection serves the host.
  sftp_unavailable?: true,
  // Only when the host keeps a daemon (#79) and the hub saw its SSH server refuse the
  // socket forwarding a daemon is reached through (#765): the hub reaches the daemon
  // through a relay there, and the host's terminals still outlive its connection
  // (SPEC.md § 3, #755). A note, not an error. Remembered in the hub's memory for the route it was seen on, so said
  // with or without a connection, until that route changes, a person's Connect or
  // Reconnect of the host asks the server again, or the hub restarts.
  socket_forwarding_refused?: true,
  // Only while the host's connection runs its agent on stdio although the host keeps a
  // daemon, because the Windows host's SSH session lets no process outlive it (#755):
  // the agent's own words for why. Absent once a later connection reaches a daemon, or
  // the host is disconnected. A note, not an error.
  remote_daemon_unavailable?: string,
  // Only while the host's user has disconnected it (POST /api/hosts/:id/disconnect,
  // § 6, #648): the hub does not reach for it again until someone acts on it. Every
  // SESSION_STATE of that host carries it until then, and none after: a client takes
  // its absence as the flag gone. A client shows such a host apart from one merely
  // offline, or one the hub lost.
  disconnected_by_user?: true
}

// Hub → every client, attached to the channel or not: each one holds every
// channel in its state, as STATE_SYNC gives it (#559).
// A status can be said again without having changed: once a host is reached
// again, a terminal it still runs that has clients attached is said to be
// "live", since their last ATTACH_OK may have been `cached` (#556).
{
  type: "CHANNEL_STATE",
  channel_id: string,
  session_id: string,
  status: "born" | "live" | "orphan" | "dead",
  exit_code?: number,
  // Only with "dead", when the hub ended the terminal itself (#580), or kept
  // local history after SSH daemon recovery (#1282, #1285). Stored with the
  // end in channels.end_reason and cleared when the terminal runs again, so
  // The channel list (§ 6) carries it too. STATE_SYNC (§ 4.6) replays "killed"
  // and "ssh_daemon_detached" for channels that are still listed.
  end_reason?: "killed" | "stopped" | "ssh_daemon_lost" | "ssh_daemon_detached",
  // Only with "dead": the ULID the hub gave this end, new at each end and the same when the end is
  // told again (#932). Absent for an end recorded before end ids. A window hearing a "dead" with
  // another end_id than the one it holds for that channel takes that end's exit_code and
  // end_reason, removed when absent; any other status, and CHANNEL_CREATED, clear the end it held.
  end_id?: string
}

// end_reason "killed": that terminal, or its session, was stopped on purpose.
//   - DELETE /api/channels/:id on a live channel (the UI's Kill), including one
//     this hub run does not hold, which it marks dead with the reason directly;
//   - DELETE /api/sessions/:id, for every terminal of that session;
//   - DELETE /api/hosts/:id?force=true, for every terminal of that host (#910);
//   - POST /api/channels/:id/restart on a live channel whose restart failed after
//     ending its shell: that shell's exit is the terminal's end (§ 3.2, #1113).
// end_reason "ssh_daemon_lost": the agent was absent and the replacement's
// inventory did not contain the terminal. Keep the saved pane open and offer
// manual actions, even when automatic close or restart is configured.
// end_reason "ssh_daemon_detached": the saved SSH host now uses a separate
// agent. Preserve the old pane and show its saved output. This reason does
// not report the state of the old remote PTY or authorize its destruction.
// end_reason "stopped": it ended with its agent or its hub, which nobody aimed at it.
//   - POST /api/hosts/:id/agent/replace, for each CHANNEL_EXIT the stopping agent
//     sends while the hub stops it, and, once the stop is confirmed, for every other
//     terminal the hub held on that host: a daemon's connection ends before its
//     terminals' CHANNEL_EXITs reach the hub (#599);
//   - quit (POST /api/quit), for every "dead" the hub reports once it is quitting and
//     that was not a kill: the local agent's CHANNEL_EXITs, and the session closing
//     when it goes.
// A client never restarts or closes a terminal on such an end as it happens, whatever
// "When a terminal ends" says, and shows that it was stopped from elsewhere: a kill
// was meant, and acting on a stop would race the replacement or the quit (#580).
// Found later, at a reload or the next launch, an end follows the setting once its
// pane is on screen in the window that has the focus (#592), save a "killed" one,
// which keeps asking: the pane reads the reason from STATE_SYNC or the channel list.

// Hub → ALL connected clients: a new channel was created by any client.
// Observers use this to add the channel to their list without a fetchChannels.
// The spawning client receives it too and deduplicates (no-op if already present).
{
  type: "CHANNEL_CREATED",
  host_id: string,
  channel_id: string,
  session_id: string,
  shell?: string,       // absent: none of its own, its agent's default (#583)
  args?: string[],
  cwd?: string,
  cols: number,
  rows: number,
  status: "live",
  display_title: string,
  created_at: string,   // ISO 8601
  updated_at: string    // ISO 8601
}
```

### 4.8 PING / PONG

```typescript
{ type: "PING" }
{ type: "PONG" }
```

The hub answers a PING with a PONG, in the order of the frames it receives, and closes no socket for a
missing one. A PING is checked against the token like any frame, and is not a use of it.

**In a browser**, the page sends one to learn whether the hub still answers, since a network can go
away without closing the socket (#1562): every 15 s once the hub has answered its AUTH; 1 s after
something is typed; and when the page is shown again or the network comes back. Any message of the hub
is an answer. Without one for two waits of 7.5 s in a row (3 s when the page is shown again or the
network comes back), and with nothing leaving of what it still had to send, the page gives the
socket up and reconnects, as after any loss. An AUTH starts the same waits. Each socket given up this
way doubles the waits, up to eight times, until a PONG comes, so that one long message on a slow link
does not end every connection. A retry that has not connected within 15 s gives way to the next one.

So, on a connection whose last PING was answered, a silent loss is noticed at most 30 s after it, and at
most 16 s after the first key sent as INPUT. Later than that, when something starts the waits anew (a
message the hub sent before the loss, a wake, something still leaving), when the browser slows the
timers of a hidden page, and after a socket given up, until a PONG. Keys typed while a paste is being
sent are sent after it, and dropped when the connection is lost before (§ 4.21).

What is typed between the loss and its detection may be lost. An INPUT sent before a PING that was
answered did reach the hub; when the connection is lost with one that has no such proof, the page says
that it may not have arrived, and never sends it again. What a terminal sends by itself (focus, mouse,
answers to a program) is left out where its bytes are not those of a key, and so is a connection the
page closes on purpose.

The desktop application, whose hub runs on the same computer, sends no PING.

### 4.9 HOST_VERIFY (SSH Fingerprint)

```typescript
// Hub → UI (unknown host key, or key mismatch warning)
{
  type: "HOST_VERIFY",
  host_id: string,
  fingerprint: string,         // "SHA256:<base64>", unpadded as OpenSSH prints it
  algorithm: string,           // the fingerprint's hash: "SHA256"
  old_fingerprint?: string,    // set when stored key differs — MITM warning
  prompt_id: string,           // correlation ID, echoed in the response
  delivery_epoch: number,      // as on AUTH_PROMPT (§ 4.10); not echoed
  first_connect?: boolean,     // no key pinned for this host on the route of this attempt
  hostname?: string,           // the address that presented the key
  known_hosts?: {              // what the hub found about the key in the user's known_hosts files (SECURITY.md § 3.3)
    verdict: "trusted" | "other-key",
    file: string,
    line: number               // 1-based
  }
}

// UI → Hub (user decision)
{
  type: "HOST_VERIFY_RESPONSE",
  host_id: string,
  action: "trust_permanent" | "trust_once" | "reject",
  prompt_id: string            // echoes HOST_VERIFY's prompt_id
}
```

The hub answers a response without a `prompt_id`, or with another `action`, with an
`INVALID_INPUT` error. It ignores a response from any client but the one the prompt was last sent
to.

### 4.10 AUTH_PROMPT / AUTH_PROMPT_RESPONSE (SSH Credentials)

Used when the hub needs to obtain a secret from the user interactively during SSH connection (password auth, key passphrase, or elevation prompt).

```typescript
// Hub → UI
{
  type: "AUTH_PROMPT",
  host_id: string,
  prompt_type: "password" | "passphrase" | "elevation",
  message: string,   // human-readable prompt text (e.g. "Enter password for user@host")
  prompt_id: string, // correlation ID, echoed in the response
  delivery_epoch: number // rises each time the prompt is sent again to another client
}

// UI → Hub
{
  type: "AUTH_PROMPT_RESPONSE",
  host_id: string,
  secret: string | null,   // null = user cancelled
  remember_session?: boolean,  // a key's passphrase: keep it in the hub's memory for 15 min
  prompt_id: string,       // echoes AUTH_PROMPT's prompt_id
  delivery_epoch: number   // echoes AUTH_PROMPT's delivery_epoch
}
```

The hub answers a response without a valid `prompt_id` or `delivery_epoch` with an `INVALID_INPUT`
error. It ignores a response from any client but the one the prompt was last sent to, and one whose
`delivery_epoch` is not the prompt's latest.

A key's passphrase that does not decrypt the key is asked for again, as OpenSSH does, by a new
AUTH_PROMPT whose `message` says so (`Wrong passphrase for <key path>. Try again.`), until one
decrypts it or the person cancels (#812). A password the server refuses is asked for again the same
way (`Wrong password for <user>@<host>. Try again.`), once that connection is closed, and the host
dialled again, until the server takes one or the person cancels (#815); a jump's is asked under the
jump's `host_id`. A server that takes no password, or a failure of any other kind, is not asked for
another. A cancelled password or passphrase ends a session's connection with `AUTH_CANCELLED`
(§ 4.14), and a connection test with a `TEST_CONNECT_FAIL` whose `code` is `AUTH_CANCELLED`
(§ 4.11).

```typescript
// Hub → UI: dismiss a prompt the hub no longer waits on
{ type: "PROMPT_CANCEL", prompt_id: string }
```

The hub sends PROMPT_CANCEL for an AUTH_PROMPT, a HOST_VERIFY (§ 4.9) or an AGENT_BINARY_VERIFY
(§ 4.15) to the client it asked: when it asks another client instead, which gets the prompt again
with a higher `delivery_epoch`, and when the connection the prompt was for is given up.

**Security note:** The hub writes none of these secrets to disk. A password is used for the SSH
handshake and dropped; one the server refused is replaced by the next one asked for (#815). A key's
passphrase is kept in the hub's memory, per host, for 60 s, or 15 min with `remember_session`, so
that a reconnect needs no prompt; one that does not decrypt the key is dropped from it at once,
before it is asked for again (#812). An elevation password is kept in the
hub's memory, per host and client, for 5 min when it was typed to open an elevated terminal and
15 min when it was typed to restart one, and sent to the agent in the SPAWN that needs it
(SECURITY.md § 4.3).

### 4.11 TEST_CONNECT (SSH Connectivity Test)

Allows the UI to test SSH connectivity for a host without creating a full session, through its declared jump under the session's jump rules (`docs/SECURITY.md` §3.3b). The hub may send `AUTH_PROMPT` messages for the target or bastion and `HOST_VERIFY` for the target; an unknown bastion is refused without a `HOST_VERIFY`, possibly after its credential was asked for. Invalid proxy fields or an invalid `ssh_config_host` receive `TEST_CONNECT_FAIL` with the request's `host_id`.

`ssh_config_host` is the `~/.ssh/config` alias of the entry the New Host dialog's picker filled the host from; the dialog sends it only while its source is that picker and an entry is picked, and stores the same alias on the new host. The hub applies it as a session of the saved host does: its `IdentityAgent none` keeps the SSH agent from signing a key file, and it is one of the names `known_hosts` is looked up under: for an `@revoked` line, for what the key question says about the key, and for `[ssh] trust_known_hosts`. Absent, a saved host's own alias applies while the request keeps its route.

The optional `platform` reports `system`, optional `os` and `arch`, `agent` (`ready`, `download`, `unsupported`, or `unknown`), and `agentVersion`.

```typescript
// UI → Hub
{
  type: "TEST_CONNECT",
  host_id: string,       // real host ID for saved hosts, client-generated temp ID for unsaved
  hostname: string,
  port: number,
  ssh_auth: "agent" | "key" | "password",
  ssh_key_path?: string,
  ssh_user?: string,
  ssh_proxy_host_id?: string, // saved jump host; mutually exclusive with spec
  ssh_proxy_spec?: string,   // ProxyJump address
  ssh_proxy_user?: string,   // with ssh_proxy_host_id: the user the jump is reached as, over its host's (#1047)
  ssh_proxy_port?: number,   // with ssh_proxy_host_id: the port, 1-65535, over its host's (#1047)
  ssh_config_host?: string,  // ~/.ssh/config alias of the picked entry, 1-256 characters
  connect_timeout_seconds?: number // the form's connection timeout (#1034)
}

// Hub → UI (success)
{ type: "TEST_CONNECT_OK", host_id: string, platform?: TestConnectPlatform }

// Hub → UI (failure)
{ type: "TEST_CONNECT_FAIL", host_id: string, message: string, code?: "AUTH_CANCELLED" }
```

The test waits 10 s for the server, its jump's whole route included, unless the host has a
connection timeout (#1034): `connect_timeout_seconds` when it is a whole number from 20 to 120 (any
other value is ignored), else a `ConnectTimeout` of 20 s or more that `~/.ssh/config` gives the
saved host's alias, which an edit keeps, then the hostname. With one, the server, the jump's
connection and the jump's channel each get that long, as a session's connection does (§ 4.4).

`code` is `AUTH_CANCELLED` when the person cancelled the password or passphrase asked for (§ 4.10):
nothing failed, and the dialog ends the test without a result rather than show a failure (#815). It
is absent when the test failed, and `message` says why.

### 4.12 Terminal Event Relay (Hub → UI)

These messages originate from the agent (see §3.12–3.15, above, § 3.4 and § 3.20) and are relayed by the hub to all UI clients attached to the affected channel.

```typescript
// Terminal title changed (OSC 0/2)
{ type: "TITLE_CHANGE",   channel_id: string, title: string, display_title?: string }

// Foreground process name changed
{ type: "PROCESS_TITLE",  channel_id: string, title: string, display_title?: string }

// Its working directory changed, or was read for a CWD_QUERY (§ 3.20): the agent's
// CWD_CHANGE, its fields as the agent sent them
{ type: "CWD_CHANGE",     channel_id: string, cwd: string | null, source: "shell" | "process" | "start",
  at_prompt?: boolean, foreground?: string, other_host?: string }

// Terminal bell (\x07)
{ type: "BELL",           channel_id: string }

// OSC 9 desktop notification
{ type: "NOTIFICATION",   channel_id: string, message: string }

// Input typed into this terminal was dropped: it takes no input (§ 3.4, #767)
{ type: "INPUT_DROPPED",  channel_id: string }
```

`INPUT_DROPPED` is the agent's `ERROR { code: "INPUT_DROPPED" }`, relayed once per gap as the agent
says it, under a type of its own: a client waiting on an answer to its own request takes an ERROR for
that answer, and this one answers nothing. The pane writes a dimmed line of its own in the terminal,
saying that what was typed was dropped because the terminal is not taking input.

### 4.13 Agent Fetch Messages (Hub → UI)

Broadcast to all authenticated UI clients for agent-manager fetch jobs accepted by `POST /api/agents/fetch`. Wire keys are snake_case.

```typescript
// Progress
{
  type: "AGENT_FETCH_PROGRESS",
  job_id: string,
  os: "linux" | "windows" | "darwin",
  arch: "x64" | "arm64",
  downloaded: number,
  total?: number,
  phase: "download" | "verify"
}

// Success
{
  type: "AGENT_FETCH_DONE",
  job_id: string,
  path: string
}

// Failure
{
  type: "AGENT_FETCH_ERROR",
  job_id: string,
  code: string,
  message: string
}
```

### 4.14 ERROR

```typescript
{
  type: "ERROR",
  code: string,
  message: string,
  channel_id?: string,
  host_id?: string,
  host_status?: "starting" | "active" | "detached" | "disconnected" | "closed",  // on HOST_UNREACHABLE only: the host's session, as SESSION_STATE says it (§ 4.7)
  request_id?: string  // on an ERROR that answers a SPAWN naming itself only: its request_id (§ 4.4)
}
```

**Error codes:**

An unknown or refused token is not an ERROR: it is `AUTH_FAIL` (§ 4.1).

| Code | Meaning |
|------|---------|
| `MALFORMED_MESSAGE` | The frame does not decode as MessagePack, or, after AUTH, decodes to something that is not an object with a string `type` |
| `INVALID_INPUT` | A field the hub checks is refused: an id that is not a ULID, `cols` or `rows`, `shell`, `cwd`, `env`, INPUT over 64 KiB, a prompt's answer |
| `CHANNEL_NOT_FOUND` | ATTACH on a terminal the hub has no record of (§ 4.2) |
| `CHANNEL_DEAD` | ATTACH on a terminal that has ended; carries `channel_id` and `last_output`, what it last printed (§ 4.2, #927) |
| `CHANNEL_NOT_REUSABLE` | SPAWN with `reuse_channel_id` refused; `channel_id` names that terminal (§ 4.4) |
| `WRITE_LOCK_DENIED` | INPUT from a client that does not hold the write lock, or FILES_PANEL from one that does not (§ 4.20); carries `channel_id` |
| `HOST_NOT_FOUND` | SPAWN on a host this hub does not list; carries `host_id` |
| `HOST_BUSY` | SPAWN refused while Replace holds the host, at `SessionManager.spawnOnHost` or, for one already under way, before its frame is written: "This host's agent is being stopped." |
| `HOST_UNREACHABLE` | SPAWN refused because its host is away: the hub is reconnecting it, or lost it while the terminal started, or, for a SPAWN marked `automatic`, its user disconnected it (#648). Carries `host_id` and `host_status`, and `channel_id` for a terminal being brought back (§ 4.4, #605) |
| `HUB_QUITTING` | SPAWN refused: the hub is quitting |
| `SSH_CONNECT_FAILED` | The SSH connection a SPAWN needed failed |
| `AUTH_CANCELLED` | The SSH connection a SPAWN, or the host menu's Connect, needed was not made: the password or key passphrase asked for (§ 4.10) was cancelled. Not a failure: a pane shows no reason for it, and no toast says it (#812). Also the `code` of a `TEST_CONNECT_FAIL` the same cancel ends (§ 4.11, #815) |
| `SSH_HOST_KEY_REJECTED` | The user rejected the host's key (§ 4.9) |
| `SSH_HOST_KEY_REVOKED` | The host's key is marked `@revoked` in a `known_hosts` file; carries `host_id` |
| `SSH_JUMP_UNUSABLE` | The host's jump cannot be used (SECURITY.md § 3.3b); carries `host_id` |
| `AGENT_BINARY_REJECTED` | The user refused the agent binary found on the host (§ 4.15); carries `host_id` |
| `AGENT_BINARY_UNTRUSTED` | The agent binary found on the host cannot be checked; carries `host_id` |
| `AGENT_NOT_AVAILABLE` | The hub has no agent binary for the host, and could not fetch one; carries `host_id` |
| `AGENT_VERSION_MISMATCH` | The agent the hub deployed reports another version than the hub's. Sent to every client, with `host_id` |
| `ELEVATION_CANCELLED` | The user cancelled the password an elevated SPAWN needs (§ 4.10) |
| `INVALID_CUSTOM_COMMAND` | The custom elevation command is not one the hub runs |
| `SPAWN_FAILED` | A SPAWN failed for another reason, the agent's ten seconds running out included |
| A SPAWN_ERR code | The agent refused the SPAWN: its code is passed on (Agent Error Codes, § 6) |

### 4.15 AGENT_BINARY_VERIFY (Remote Agent Binary)

```typescript
// Hub → UI: an agent binary on an SSH host that no one here has approved
{
  type: "AGENT_BINARY_VERIFY",
  prompt_id: string,
  delivery_epoch: number,      // as on AUTH_PROMPT (§ 4.10); not echoed
  host_id: string,
  hostname: string,
  remote_path: string,
  remote_sha256: string,
  os: "linux" | "darwin" | "windows",
  arch: "x64" | "arm64",
  mismatch: boolean,           // true: it is not the binary pinned for this host
  pinned_sha256?: string       // the pinned hash, when mismatch
}

// UI → Hub
{
  type: "AGENT_BINARY_VERIFY_RESPONSE",
  prompt_id: string,
  action: "trust_permanent" | "trust_once" | "reject"
}
```

`trust_permanent` pins the hash on the host, `trust_once` trusts it for this hub run, and `reject`
ends the connection with `AGENT_BINARY_REJECTED` (§ 4.14). The response is checked and routed as
HOST_VERIFY_RESPONSE's is (§ 4.9).

#### Starting a separate agent for a pre-upgrade host

On explicit Connect or Reconnect for a saved Linux SSH host with old panes but no daemon
binding, the hub may send `SSH_DAEMON_MIGRATION_CONFIRM` after authenticating the target
and verifying absence at the attempted socket. It carries `prompt_id`, `delivery_epoch`,
`host_id` and the authenticated `destination`. The hub sends it only to the requesting
window whose credential matches the HTTP request. That window replies with
`SSH_DAEMON_MIGRATION_RESPONSE`, echoing the prompt id and delivery epoch and giving
`accept: boolean`. Cancellation withdraws the prompt. After an uncertain dispatch, the
same host's explicit Connect or Reconnect only probes the already reserved endpoint.

### 4.16 AGENT_SYNCED (Hub → UI)

```typescript
{ type: "AGENT_SYNCED", host_id: string, hostname: string, message: string }
```

Sent to every client when the hub has replaced the agent binary on an SSH host with its own. A
daemon already running there still answers until it is replaced (§ 4.7, `outdated_agent`).

### 4.17 CONFIG_CHANGED (Hub → UI)

```typescript
{
  type: "CONFIG_CHANGED",
  scope: "ui" | "appearance" | "global" | "host" | "channel" | "logging",
  host_id?: string,     // scope "host"
  channel_id?: string   // scope "channel"
}
```

Sent to every client once configuration is written, so each reads that scope again (#479):
`PUT /api/config/ui` (`ui`), `PUT /api/config/appearance` and every theme write (`appearance`),
`PUT /api/config/global` (`global`), and `PATCH` of a host's or a channel's profile (§ 6).
`logging` says that what `GET /api/logging` answers may have changed: a switch, an end, a host added, removed
or changed, a connection to an agent taken up or lost. Changes that come together are one message.

### 4.18 HOSTS_CHANGED (Hub → UI)

```typescript
{ type: "HOSTS_CHANGED", scope: "hosts" | "groups" | "both" }
```

Sent to every client once the hosts or the host groups are written, by any client or the API, so
each reads that list again (#783): `hosts` for `GET /api/hosts`, `groups` for
`GET /api/host-groups`, `both` for both. The writes: `POST /api/hosts`, `PUT /api/hosts/order`,
`PUT` and `DELETE /api/hosts/:id` (a move to another group included),
`POST /api/hosts/:id/duplicate`, `POST /api/hosts/import`, `PATCH /api/hosts/:id/profile`, and a
`POST /api/hosts/:id/agent/stop-keeping` answered 200 (`hosts`); `POST /api/host-groups`,
`PUT /api/host-groups/order` and `PUT /api/host-groups/:id` (`groups`);
`DELETE /api/host-groups/:id`, whose hosts are left in no group (`both`). What the hub records of a
host on its own is a write too (#789), `hosts`: its OS and architecture once detected, the shells
its agent found and its default one, a host or jump key pinned, an agent hash pinned, the local host
created again, the No that Stop keeping an agent stores. A refused write, a read, and a record that
finds what is already stored, as a connection does each time, send nothing.

The hub sends one for a burst: once no such write has come for 100 ms, and no later than 1 s after
the first, with the scopes of the burst merged. An import of twenty hosts, or twenty `POST`s in
quick succession, is one message. The client that wrote receives it too, and reads the same list again; the web
client waits 150 ms and reads once for every message in that time, and shows no list it read while
one of its own writes was under way.

### 4.19 Uploads: TRANSFER_* (#833)

Sending files to the host a terminal runs on. Everything but the bytes goes over the WebSocket;
the bytes go over REST, chunk by chunk (§ 6, Transfers), so that a window's terminal output is
never queued behind them. An upload is
bound to its host and its destination folder from its start, and outlives the terminal it started
from: the terminal ending, or being killed, stops nothing.

**Starting (UI → Hub).**

```typescript
{
  type: "TRANSFER_START",
  request_id: string,          // the client's own, echoed by the answer
  channel_id: string,
  dir: string,                 // absolute, as the files routes take it (§ 6, Host Files)
  items: [{ rel_path: string, kind: "file" | "dir", size?: number, mtime?: number }],
  on_conflict: "ask" | "replace" | "keep_both" | "skip",
  rejoin?: string              // an upload's id: only on a start the window sends by itself (below)
}
```

`rel_path` is `/`-separated under `dir`; `size` (bytes) is required for a file; `mtime` is in
milliseconds since the epoch, kept at the destination when given. Folders are items too, so empty
ones are created, and every folder an item is in must be an item. `on_conflict` is what the client
resolved from `transfer_on_conflict` (CONFIG_REFERENCE.md). The hub, in order:

1. checks the window may type into that terminal, as INPUT is checked (§ 4.5): it holds the write
   lock, or nobody does. Otherwise `WRITE_LOCK_DENIED`;
2. connects the host if its session closed, as a Connect does, through the acquisition a SPAWN
   uses: a passphrase or a host key is asked of this window (§ 4.9, § 4.10). `HOST_NOT_CONNECTED`
   when it is not reached;
3. checks the destination is a folder, and the whole tree before any byte moves: every path a
   relative path of names, no name twice, every folder named (`INVALID_ITEMS`); on a Windows host,
   every name of every path (a device name such as `CON` or `com1.txt` with any extension, a
   trailing dot or space, `<>:"/\|?*` or a control character), two names that differ only by
   case, and the full path at the destination over 259 characters (`INVALID_NAMES`). The answer
   lists every path refused (`names`, the first 1,000), so that the client leaves them out or
   cancels: nothing is half sent for a name found later. At most 100,000 files, and 200,000 items
   (`TOO_MANY_FILES`, whose message suggests an archive);
4. joins an upload of the same tree to the same folder that a window left (same relative paths,
   kinds, sizes and times; below): the first whose own terminal this window may type into, whatever
   terminal the start names, or `WRITE_LOCK_DENIED` when there are only others. With `rejoin`, it
   joins the upload of that id, under the same rule, or none: `TRANSFER_NOT_FOUND`. Without it, when there is none to join, it checks the free space,
   when the host says it (`INSUFFICIENT_SPACE`), and lists each folder of the destination the upload goes into once, to
   find what already has each item's name. The lock is checked again before the upload is added
   (`WRITE_LOCK_DENIED`, nothing created).

It answers the window that asked:

```typescript
{
  type: "TRANSFER_ACCEPTED",
  request_id: string, transfer_id: string, channel_id: string, host_id: string,
  dir: string,                 // normalised for the host
  joined: boolean,
  items: [{ item_id: number, state, existing?: { kind, size, mtime }, type_clash?: true }],
  folder_conflicts: [{ item_id: number, conflicting: number, total: number }]
}
```

`items` follows the order TRANSFER_START gave; `item_id` is what every later message and route
names the item by. `folder_conflicts` says, per folder, how many of the files under it would
conflict, of how many ("7 of 120"). Or it answers
`{ type: "TRANSFER_ERROR", request_id, code, message, names? }`, and nothing has moved.

**States.** Each file and folder is, and each message says:

| State | Meaning |
|-------|---------|
| `queued` | Waiting its turn, or for its folder to be in place |
| `sending` | The hub takes its bytes, from `acked` on (a file) |
| `verifying` | Every byte is on the host: its size is checked, and over SSH commands its SHA-256, then it is placed |
| `placed` | Under its name; `outcome` says how |
| `failed` | With its `reason` and `code`; its temporary removed. Retry sends it again |
| `skipped` | Left out, as an answer or `on_conflict` said |
| `conflict` | Something has its name at the destination: it waits for an answer, the others go on |
| `cancelled` | Stopped, its temporary removed. A Retry of that file sends it again |
| `interrupted` | Stopped by the window that sent it leaving, by the connection ending, or by the hub stopping; its temporary kept. Retry or a resume takes it up again |

`outcome` is `placed`, `replaced`, `kept_both` (with `final_name`), `skipped`, and for a folder
`created` or `merged`: a saved policy never acts unseen. `verification` is `size`, `sha256`,
`no_hash_tool` (over SSH commands, on a host with no tool to hash with: the size check stands), or
`size_resumed` (over SSH commands with `transfer_verify` on, a file whose first bytes a hub before a
restart sent: their hash ended with that hub, and the size check stands, #860).

An upload as a whole is `running` while a window sends it, `interrupted` once no window does (it
left, its connection was closed on purpose, the hub restarted), `done` once nothing is left to
send, answer or place, and `discarded` once dropped (below). The upload list (§ 6) gives it, and
TRANSFER_STATE says each change.

**Following (Hub → UI)**, to every client attached to the terminal, readers included, and to the
window that sends the bytes:

```typescript
{ type: "TRANSFER_PROGRESS", transfer_id, channel_id,
  items: [{ item_id, state, acked?, outcome?, final_name?, verification?, reason?, code? }],
  folders: [{ item_id, files, bytes, acked, states: { <state>: count } }],
  totals: { files, bytes, acked, states } }
{ type: "TRANSFER_CONFLICT", transfer_id, channel_id,
  items: [{ item_id, existing: { kind, size, mtime } | null, type_clash?: true, late?: true }] }
{ type: "TRANSFER_DONE", transfer_id, channel_id, totals }
{ type: "TRANSFER_STATE", transfer_id, channel_id, host_id,
  state: "running" | "interrupted" | "done" | "discarded",
  reason?: "needs_passphrase" | "needs_password" | "host_key_not_accepted" | "host_unreachable" }
```

PROGRESS carries what changed since the last one, said 100 ms after the first change, or as soon
as the work at hand is done when a file starts sending, or when an error stops it as it is opened,
sent, checked or placed, since the window sends a file's bytes only once told (#873, #1520): the
items, and the folders whose files changed,
`acked` being the bytes the host acknowledged, the contiguous prefix it holds. `folders` and
`totals` count files only ("118 of 120 placed, 2 failed"). CONFLICT lists the items that found
something under their name after the start had looked (`late`): a file that appeared meanwhile, or
a file where a folder was to be created. DONE says nothing is left to send, answer or place;
failed and cancelled files may still be retried. STATE says the upload's own state when it changes,
and, after a resume that could not reach the host, why (below); it goes to the window that asked
too. A client attached later reads an upload with `GET /api/transfers?channel_id=` and
`GET /api/transfers/:id` (§ 6). A window whose start joined an upload is told its state right after
ACCEPTED, even one said before: it may have been away when it was.

**Answering (UI → Hub).** Each names a `scope`: an item's id (a folder's: everything under it),
or `"upload"`, the whole upload.

```typescript
{ type: "TRANSFER_RESOLVE", transfer_id, scope: number | "upload", action: "replace" | "keep_both" | "skip" }
{ type: "TRANSFER_RETRY",   transfer_id, scope: number | "upload" }
{ type: "TRANSFER_CANCEL",  transfer_id, scope: number | "upload" }
```

- RESOLVE answers the conflicts under the scope. A file whose bytes are on the host already (a late
  conflict) is placed at once; another is queued, then sent. A type clash (a folder where a file
  goes, or the reverse) takes only `keep_both`, the incoming one becoming `name (1)`, or `skip`:
  `replace` on it alone is refused (`INVALID_ACTION`), and under a wider scope leaves it waiting.
  An existing folder is never replaced: it is merged into, and each file in it that exists is a
  conflict of its own. "Always do this" is the client's: it writes `transfer_on_conflict` for the
  host or everywhere with `planProfileWrite` (`@lasterm/shared`), as Settings does, then answers.
- RETRY queues again the `failed` and `interrupted` files and folders under the scope. A `cancelled`
  one is chosen only when the scope is that very item: the retry of a folder or of the whole upload
  leaves the cancelled files in it alone. The folders that what is chosen is in are queued again
  too when they are not in place, cancelled ones included. A placed file is never sent again. One
  with a kept temporary resumes where the host's bytes end; a whole one is only placed. The host is
  connected first if it is not; the uploads its dropped link had stopped then go on too, whole but
  for their cancelled files.
- CANCEL stops what is queued, sending, in conflict or interrupted under the scope, and removes
  their temporaries. Placed files stay where they are.

Each is refused with `TRANSFER_ERROR` `{ transfer_id, code, message }`: `TRANSFER_NOT_FOUND`,
`ITEM_NOT_FOUND`, `INVALID_ACTION`, `HOST_NOT_CONNECTED` (a retry that could not reach the host),
or `WRITE_LOCK_DENIED`.

**Resuming and discarding (UI → Hub, #860).** Each names one upload or several ("Resume all",
"Discard all"), at most 1,000:

```typescript
{ type: "TRANSFER_RESUME",  transfer_ids: string[],
  // What the window found of their files before resuming them (#837), at most 100,000.
  files?: Array<
    | { transfer_id, item_id, action: "skip", why: "gone" | "changed" | "unreadable" }
    | { transfer_id, item_id, action: "restart", size: number, mtime?: number }
  > }
{ type: "TRANSFER_DISCARD", transfer_ids: string[] }
```

- RESUME takes up interrupted uploads, the window that asks sending their bytes from then on. It is
  lock-checked as a start is (for an ended terminal, by the device that started it), and only a
  window of the device that started an upload may resume it, since only that device holds its
  files (`NOT_THE_SENDER`). One window at a time has an upload: while another sends it, or resumes
  it and the hub is still looking at its files, a RESUME is refused with `NOT_THE_SENDER` too. The hosts are reached one at a time, in the order named: a host not
  connected is connected as a Connect does, as part of the same request, its passphrase or host-key
  question put to this window (AUTH_PROMPT, HOST_VERIFY, § 4.9, § 4.10), with no separate connect
  step. A question cancelled, or a host that cannot be reached, leaves that host's uploads
  `interrupted` with a `reason` (`needs_passphrase`, `needs_password`, `host_key_not_accepted`,
  `host_unreachable`), said by TRANSFER_STATE (to the window that asked each time, to the others
  when it changes) and kept for the list and STATE_SYNC, so that the row
  can say "Not resumed: <host> needs its passphrase"; the next host goes on, and the next RESUME
  asks again. Reached, each file of an upload is looked at before any byte moves: a placed file is
  never sent again; a file whose temporary is at least as long as what its host acknowledged
  (`acked`) has it cut to that (SFTP `setstat` size, `truncate -s` else `dd`, `SetLength`, the hub's
  `truncate`) and goes on from there; one whose temporary is missing or shorter starts again under a
  new one; a whole temporary is only placed. Then what failed, was cancelled or interrupted is
  queued, the cancelled files too, and TRANSFER_PROGRESS gives each file's `acked`.
- `files` says what the window found reading the files again (#837), each one not placed nor
  skipped, once its host is reached and before any byte moves: `skip` leaves it out, its
  temporary removed, `skipped` with a reason (`gone`: "no longer on the device that sent it",
  `changed`: "changed since it was sent", `unreadable`: "could not be read on the device that
  sent it"); `restart` sends it again from its first byte with the `size` and `mtime` it has now,
  its temporary removed and its record changed. A file not named goes on from its `acked`. A
  `files` that is not such a list is refused as a whole with `INVALID_INPUT`, and nothing is
  resumed.
- DISCARD drops at once all the uploads it names that the window may discard: what they were doing
  stops, TRANSFER_STATE says `discarded`, and then their temporaries are removed by their recorded
  paths, the host reached as for a resume. A host that cannot be reached keeps the record,
  `discarded`, and its temporaries are removed at its next connection, whoever makes it. Placed
  files stay.

Both are refused per upload with `TRANSFER_ERROR` `{ transfer_id, code, message }`
(`TRANSFER_NOT_FOUND`, `WRITE_LOCK_DENIED`, `NOT_THE_SENDER`), and as a whole with
`INVALID_INPUT` when `transfer_ids` names none or more than 1,000.

**The write lock.** Only a window that may type into the terminal starts, answers, retries,
cancels, resumes or discards; for a terminal that ended (or was deleted), the device that started
the upload, by its token. The bytes come only from the window that started the upload (or the one
that resumed it), and only while it may type:
if the lock moves meanwhile, the files it is sending finish, and its queued files and the
conflicts wait; the new writer hears of them and may answer, retry or cancel them. They go on when
the lock comes back. The folders of an upload are made without waiting. The lock that counts is the
one of the upload's own terminal, and it is asked again when the host has answered, as the upload is
joined, added, retried or given to a window: a request whose window may not type any more is refused
with `WRITE_LOCK_DENIED`, one whose upload was discarded meanwhile with `TRANSFER_NOT_FOUND`, and one
whose window disconnected starts nothing and gets no answer. A resume that is refused once the hub
has looked at the files changes nothing of who sends the upload. What it did of `files` by then
stays done, which can end the upload: it is then `done`. A resume leaves alone a file that changed
after the hub began that look (answered, retried or cancelled meanwhile).

An upload whose link to the host dropped goes on by itself when the host is connected again, while
its window may type. Otherwise it stays `running` with its files `interrupted`, and goes on when the
lock comes back, or at the next connection after that; the new writer may retry them meanwhile (a
file whose bytes are all on the host is placed at once, the others wait for the lock).

**Windows that leave.** What a window was sending becomes `interrupted` when it disconnects or
reloads, its temporaries kept; a reload also loses the files it was dropping. The same drop again,
from any window of the same token (TRANSFER_START with the same destination and the same tree:
relative paths, kinds, sizes and times), joins that upload if no window sends or is resuming it, the
window may type into its terminal, and a file is neither placed nor skipped: `joined: true`, the item ids those of the upload, placed files skipped,
interrupted ones resumed, the rest sent, cancelled files included. The web client does it by itself
for a socket that comes back while the page still holds the files (#837), for each upload the page
started from a drop and that had a file queued, sending or verifying when the socket went: it sends
that upload's TRANSFER_START again once AUTH_OK is in, with the destination ACCEPTED gave, and the
upload's id in `rejoin`. One with no such file, but with a conflict that waits for an answer, is
listed with the interrupted uploads, for a resume. That id tells the hub that nobody asked (#1462):
it joins that upload, queues again what failed or was interrupted, and leaves the cancelled files
alone, whoever cancelled them; a cancelled folder is made again only for an item in it that goes
again. When that upload can no longer be joined (discarded, every file placed or skipped, its files
changed, or another window sends it), the hub starts nothing and answers `TRANSFER_NOT_FOUND`; the
window says so and shows the upload as interrupted, unless the hub has said since the start that it
is running or done. While the hub keeps the terminal's lock for the window that left (§ 4.5), it
refuses that start with `WRITE_LOCK_DENIED`. The window then shows the upload as interrupted and
waits, unless the hub has said since the start that it is running or done. It sends the start once
more when a WRITE_LOCK of that terminal names this connection as the holder, or nobody without
`reserved`; it goes on waiting when one says `reserved`, or names a connection this window lost. It
also sends it after 11 s, since a window that does not show the terminal hears no WRITE_LOCK. The
wait ends without another start when another window is named as the holder, which the window says as
a refusal, when the hub says that the upload is running, done or discarded, or when a person resumes
or discards it; a new cut moves it to the next connection. A second refusal is final, and treated as
the others. An absent or null `rejoin` is a start without it; any other value that names no such
upload is refused the same way. A hub that does not know the field joins as for a drop. After the
TRANSFER_ACCEPTED of any start that joins, the hub sends that window the upload's TRANSFER_STATE,
which it may have missed; a change of state is still said to every window, that one included.
A file sent again as it changed is compared as it is now. A window that no longer holds the files
asks which upload a drop would join, before it starts it (`POST /api/transfers/would-join`, § 6).

**Pace.** At most `[transfer] max_concurrent` files of a window are sent at once, whatever upload
or folder they are in; over SFTP, at most four writes of 30 KiB per file are in flight, so that the
SSH connection's send queue never holds a terminal's keystrokes far behind file data. A chunk is
answered once the host acknowledged it: the client goes at the host's pace.

Over SFTP, a small file new at its destination costs five round trips on OpenSSH (#873): the
exclusive `open`, the `write`, then its flush, time, size and close sent together (a server runs
the requests on one handle in the order they came), the hard link, and the temporary's removal,
which waits for the link since a link refused keeps the temporary for a conflict's answer. Without
`hardlink@`, the rename is the fourth and last. Only the first two hold one of the window's
`max_concurrent` places: the next file starts while one is checked and placed.

**Placing without overwriting.** Each file is written to a hidden temporary beside its target,
`.<name>.<16 hex>.partial` (its name cut short to keep within 255 bytes, or within MAX_PATH on
Windows), created exclusively, then placed without replacing anything:

| Step | SFTP | SSH commands, POSIX | SSH commands, Windows | Local |
|---|---|---|---|---|
| Create | `open` `wx` (CREAT \| EXCL \| WRITE) | `set -C; cat > tmp`, the path an `sh -c` argument | `[IO.File]::Open(…, CreateNew)` | `fs.open(…, "wx")` |
| Flush, time | `fsync@openssh.com` when offered, `futimes`, then `fstat` and `close`, all sent together | `TZ=UTC0 touch -t` | `Flush($true)`, `SetLastWriteTimeUtc` | `sync()`, `utimes` |
| Place | `hardlink@openssh.com`, then the temporary removed; without it, the plain rename | `ln`, then `rm`; without hard links, the name checked then `mv` | `[IO.File]::Move` (refuses a name that exists), tried again on a sharing violation | `fs.link`, then `unlink`; without hard links, `copyFile` with `COPYFILE_EXCL` |
| Replace (asked) | `posix-rename@openssh.com`; without it, the name removed, then the rename | `mv -f` | the file set aside, the temporary moved in, the old one deleted | `fs.rename`, tried again on EPERM or EBUSY |

SFTP version 3 has no "already exists": an exclusive open, a hard link or a rename onto a name that
exists fails with status 4 (`SSH_FX_FAILURE`), as any other failure. After one, the hub `lstat`s
the name: something there is a conflict, nothing an error (a missing folder is `NOT_FOUND`).
Win32-OpenSSH 9.5p2 (Windows Server 2022, NTFS) was checked: it honours `EXCL`; its plain rename
and `hardlink@openssh.com` both refuse a name that exists and leave it as it was; its
`posix-rename@openssh.com` replaces, so it is used for Replace only. On a server without
`hardlink@`, the hub probes once per connection whether its plain rename replaces (two empty
exclusive temporaries in the destination, one renamed onto the other); if it does, a new file
there is written under its own name directly, `wx`, so that a name taken is a conflict before any
byte moves. On a POSIX host whose file system makes no hard links, the check before `mv` leaves a
short race, as OpenSSH's own rename does. A placement refused because the name was taken meanwhile
is a conflict, `late`: nothing is replaced unasked.

Folders are created from the destination down, before what is in them is sent: SFTP `mkdir`, one
per folder; a POSIX `sh -s` script with `mkdir --` per folder, five hundred to a script; a Windows
PowerShell script holding the paths as Base64 data, `[IO.Directory]::CreateDirectory` each, five
hundred to a script; the hub's `fs.mkdir`. A folder (or a link to one) already there is merged
into; anything else there is a type clash.

**One PowerShell per upload on Windows.** Over SSH commands, a Windows file's bytes go on the stdin
of an encoded PowerShell of its own. Everything else the upload asks of the host (placing,
replacing, cutting or removing a temporary, creating folders, looking at the destination) goes
to one PowerShell per upload, which reads each script as a Base64 line on its stdin and runs it
in a runspace of its own, then prints a line of `lasterm-done-5e0c27` and Base64 of the error
that stopped it, if any (#865). Starting a PowerShell takes a second or more; a script there,
some 25 ms. It starts with the upload's first such script, and is let go when the upload ends or
after 30 s without one; a script that gives no answer in time closes it, and the next starts
another.

**Verification.** Every file's size is checked on the host before it is placed: over SFTP, the
open file's (`fstat`, sent with its flush and close), or, on a server that answers no FSTAT, its
path's once closed (`lstat`). Over SSH commands
with `transfer_verify` on (the default), the hub hashes the bytes as they pass, and the host hashes
the temporary before placement (`sha256sum`, else `openssl dgst -sha256`, else `shasum -a 256`,
each reading it on stdin; on Windows .NET's SHA-256): a file whose hashes differ fails
(`HASH_MISMATCH`) and its temporary is removed, so a corrupted file never lands under its name.
A file that resumes over SSH commands appends to its temporary only when the temporary holds
exactly the bytes the hub sent and hashed; otherwise it starts again. After a hub restart, whose
running hash ended with that hub, its temporary is cut to what the record says the host
acknowledged and appended to, and the file is checked by size, `size_resumed` (#860). Over SFTP and locally the
option does nothing. A full disk fails the file with `NO_SPACE`, its temporary removed.

**Holding the host's connection.** A running or queued upload holds its host's connection as a
terminal does: an acquisition with only an upload behind it is not abandoned, an outdated remote
daemon is not retired while one runs there (§ 3.17, #805) and is retired once the last one ends
(unless a download still holds the host, § 6 Downloads),
and Disconnect, Reconnect, `DELETE /api/sessions/:id`, Stop keeping an agent and Replace answer 409
`TRANSFERS_WOULD_STOP` with `transfers`, the count, until the request says to stop them (§ 6).
Forced, they become `interrupted`, and a retry resumes them. The local host's uploads go through
the hub's own file system, which none of these touch. `DELETE /api/hosts/:id` instead answers
409 `TRANSFERS_RUNNING` when `transfersOn(hostId)` is positive, for local hosts too; no `force`
overrides it (#910). This counts the uploads Disconnect would stop: a start being prepared, or
an upload with an operation in flight, folders being created, or a source present and files
queued, sending or verifying. An upload whose remaining files only wait on a conflict answer
is not counted; its rows are deleted with the host.

**Kept across a restart (#860).** An upload is kept in `meta.db` (STORAGE.md § 3.9): a state change
is written at once; a file's `acked`, the contiguous prefix its host acknowledged, once 8 MiB more
are there or within 2 s, and all of it when the hub quits, before its agents stop. With several
SFTP writes in flight a later one can land first, so a temporary's size proves nothing, and after a
crash the host may hold more than the record says: a resume cuts it back. After a restart (a crash,
an update, a quit) every upload that was moving is `interrupted`, each file that was being sent or
placed too, and STATE_SYNC lists them to every window. The hub resumes nothing by itself after a
restart: background reconnects use only a cached passphrase, and that cache is empty after one;
only a window takes an upload up again, with a RESUME or a start that joins it. An
upload whose window is still open and whose link merely dropped resumes by itself when the hub
reconnects its host, but for its cancelled files, which stay so (#1447). A same drop again
(TRANSFER_START with the same tree) joins an interrupted upload after a restart as before one, and
so does by itself a window that was open all along, for what it was sending from a drop (`rejoin`,
above).

Over SSH commands a file resumed after a restart is checked by size and reported `size_resumed`.
Over SSH commands a chunk is answered once the connection took it, so after a crash the host may
hold less than the record says: that file starts again.

**Expiry and the sweep.** An interrupted upload nobody resumes is discarded 7 days after it last
changed, as Discard does, looked at when the hub starts and every hour; its temporaries are removed
when its host is next reached. When an upload starts, the hub removes from each folder of the
destination it lists the temporaries of its naming (`.<name>.<16 hex>.partial`, files only) that no
record knows and that are older than 8 days: what a hub that died before writing its record left.
A temporary a record knows is never swept, nor anything younger, nor a name of another shape. The
age is the file's own time on the host. Another hub's temporaries are unknown here: the 8 days spare
those written lately, not one that carries an older time.

**Retirement and updates.** An interrupted upload holds no connection: an outdated remote daemon
may be retired (§ 3.17, #805), and the hub updated, while one waits, its record kept. A resume
holds the host's connection from the moment it reaches for it, as a start does.

### 4.20 FILES_PANEL (the writer's files panel, #838)

```typescript
// Both ways. UI → Hub: the write lock's holder says whether its files panel is open on the
// terminal. Hub → UI: it changed, told to every client attached to the terminal.
{ type: "FILES_PANEL", channel_id: string, open: boolean }

// In ATTACH_OK (§ 4.2) and in each STATE_SYNC entry that has not ended (§ 4.6)
files_panel: { open: boolean }
```

The files panel (SPEC.md § 4, #836) is a window-level change to a terminal, as its size is
(§ 4.3, #831), and follows the same rule: the window that writes the terminal decides. The hub
keeps, per terminal and in memory only, whether the **writer's** panel is open on it: open and
attached to that terminal, the one whose pane has the focus or the one it is pinned to. It is
closed until a writer says otherwise.

- **Only the holder says it.** A FILES_PANEL from any other client is refused with
  `ERROR { code: "WRITE_LOCK_DENIED", channel_id }`, as its INPUT is, and changes nothing. While
  nobody holds the lock, after a release or during a holder's grace (§ 4.5), nobody may say it,
  and the last state stands. One whose `channel_id` is not a ULID, or whose `open` is not a
  boolean, is refused with `INVALID_INPUT`. One naming a terminal the hub does not hold is ignored.
- **One panel, on one terminal.** A window has one panel. Its opening on a terminal closes it on
  every other terminal the same client holds the lock on, so a panel moving from A to B closes on
  A and opens on B even when the client says only the second. The web says both.
- **Told on change.** Each change goes to every client attached to the terminal, the one that
  said it included; one that changes nothing goes to nobody. A client attaching reads it in
  ATTACH_OK, one connecting in STATE_SYNC.
- **When the lock moves**, the new writer's window says its own state, and that wins. The hub
  does not clear it: a writer that leaves without a word leaves its state standing.
- **Kept through a terminal's end and its restart** under the same id, as the writer's panel stays
  on the pane. A hub restarted forgets it; each writer's window says its own again once it holds
  the lock again.
- **A reader's own choice is never sent.** Each reader keeps, per terminal and in its browser,
  whether its panel follows the writer's (the default, floating over that pane), stays closed, or
  is its own (docked). Nothing of it reaches the hub.

A hub older than this neither sends nor reads any of it, and answers a FILES_PANEL with nothing;
the web then reads every writer's panel as closed. The hub logs a FILES_PANEL it applies at DEBUG,
with its channel and state.

### 4.21 PASTE / PASTE_CANCEL / PASTE_ACK / PASTE_CLOSED (#1014)

```typescript
// UI → Hub
{ type: "PASTE", channel_id: string, paste_id: number, seq: number, data: Uint8Array, last: boolean }
{ type: "PASTE_CANCEL", channel_id: string, paste_id: number }
// Hub → UI, to the window that sent the paste only
{ type: "PASTE_ACK", channel_id: string, paste_id: number, seq: number }
{ type: "PASTE_CLOSED", channel_id: string, paste_id: number,
  reason: "cancelled" | "superseded" | "out_of_order" | "overflow" | "unknown"
        | "unsupported" | "agent_lost",
  written?: number }  // from the agent; absent when the hub closed it
```

**The hub** relays a PASTE only from the terminal's write-lock holder (`isHolder`, stricter than
INPUT's check, which lets anyone through while nobody holds the lock), with a valid channel id,
`data` of at most 65,536 bytes, `paste_id` and `seq` whole numbers that fit a u32, and a boolean
`last`; otherwise `ERROR INVALID_INPUT` or `WRITE_LOCK_DENIED`. To an agent that does not say
`"paste-stream"` it answers `unsupported` and relays nothing. It gives each paste its own id toward the
agent and maps the answers back, so an answer never reaches another window's paste. A window's `seq` 0
while its own paste is still registered is refused (`INVALID_INPUT`); a later chunk of no registered
paste is dropped silently. It cancels a paste at the agent when its window leaves or the lock moves
to another window, also after its last chunk until its final answer, and tells the window
`agent_lost` when the agent that took it closes or is replaced. It relays PASTE_ACK and PASTE_CLOSED
to the owning window only, and forgets a paste at its final answer or a cancel.

**The pane**, while `streams_paste` is true for the terminal it shows:

- takes the clipboard text, removes the paste markers in it (as § 4.2), turns line breaks into `\r`,
  and refuses with a notice a text over `PASTE_MAX_BYTES` (16 MiB) in UTF-8;
- sends it in chunks of `PASTE_CHUNK_BYTES` (32 KiB), never more than `PASTE_WINDOW_BYTES` (256 KiB)
  unacknowledged, and takes an answer only for its current paste and a `seq` it sent;
- holds every `onData` (typed keys and xterm's own reports) while chunks are unsent, and sends it after
  the last one; a Ctrl+C cancels the paste while it is in progress, then goes;
- shows the progress with a Cancel button after a second, and says how much reached the terminal when
  a paste ends early: exactly with the agent's `written`, otherwise at least what was acknowledged;
- stops a paste when its socket drops, it loses the write lock or leaves the terminal, dropping what
  it held; refuses a second paste until the first's final answer.

### 4.22 RECORDING_STATE (Hub → UI)

```typescript
{
  type: "RECORDING_STATE",
  channel_id: string,
  recording_id: string | null,   // the open recording, or null once it ended or was refused
  title?: string,                // with a start: what a pane names the file it saves with
  host_label?: string,
  started_at?: string,
  end_reason?: string,           // with an end: stopped, exited, killed, restarted, gone, cap, interrupted
  refused?: "cap" | "storage"    // an automatic start that did not happen
}
```

Sent to every authenticated client at each start and end of a terminal's recording, and when the
profile's automatic start is refused (#80). It may come before the terminal's `CHANNEL_CREATED`. A
client that reconnects reads `GET /api/recordings` again: news sent while it was away reached nobody.

## 5. Protocol Sequences

### 5.1 Local Session

```
UI                          Hub                        Local agent (daemon)
 │── AUTH ──────────────────►│                           │
 │◄── AUTH_OK ──────────────│                           │
 │── SPAWN {host:"local"} ─►│── SPAWN {shell} ─────────►│── spawn PTY
 │                           │◄── SPAWN_OK {ch_id} ─────│
 │◄── SPAWN_OK {ch_id} ────│                           │
 │── ATTACH {ch_id} ───────►│── SNAPSHOT_REQ ──────────►│
 │◄── ATTACH_OK {snapshot} ─│◄── SNAPSHOT_RES ──────────│
 │── INPUT {data} ──────────►│── INPUT ─────────────────►│── pty.write()
 │◄── OUTPUT {data} ────────│◄── OUTPUT ────────────────│◄── PTY output
 │── RESIZE {cols,rows} ───►│── RESIZE ────────────────►│── pty.resize()
 │◄── CHANNEL_SIZE ─────────│ (to every attached client; the writer's RESIZE only)
 │── DETACH ────────────────►│── channel → ORPHAN        │
```

The hub reaches the local agent over its daemon socket, having sent AUTH after its HELLO
(§ 3.1b); it never opens a PTY itself.

### 5.2 Remote Session

```
UI                          Hub                        Agent
 │── AUTH ──────────────────►│                           │
 │◄── AUTH_OK ──────────────│                           │
 │── SPAWN {host:"prod"} ──►│── ssh2.connect() ────────►│
 │                           │◄── HELLO ────────────────│
 │                           │── SPAWN {shell} ─────────►│
 │                           │◄── SPAWN_OK {ch_id} ─────│
 │◄── SPAWN_OK ─────────────│                           │
 │── ATTACH ────────────────►│── SNAPSHOT_REQ ──────────►│
 │                           │◄── SNAPSHOT_RES ──────────│
 │◄── ATTACH_OK ────────────│                           │
 │── INPUT ─────────────────►│── INPUT ─────────────────►│
 │                           │◄── OUTPUT ────────────────│
 │◄── OUTPUT ────────────────│                           │
```

### 5.3 Reconnect After SSH Drop

A host that keeps a remote daemon (SPEC.md § 3.2):

```
Hub                        Agent (remote daemon)
 │ ×× SSH drops ×× ─────────│ (agent keeps PTYs)
 │── retry 1s ───────────►  fail
 │── retry 2s ───────────►  fail
 │── retry 4s ───────────►  success
 │◄── HELLO ─────────────────│
 │── AUTH {token:"", hub_key}►│ (§ 3.1b)
 │◄── AGENT_CHANNEL_STATE ───│ (ch-1, alive)
 │◄── CHANNEL_STATE_END ─────│
 │  adopt ch-1; resume OUTPUT │
```

On stdio the agent ended with the connection. The reconnect starts a new agent, and the hub
sends it a SPAWN for each terminal that had not ended, naming its `channel_id`: a new shell under
the same id. Once the loop observes its five-minute retry budget has elapsed, it schedules no
further attempt and closes a session whose connection used stdio, or whose transport is unknown
and whose effective daemon preference is No. A previously scheduled attempt
can still run after the threshold. Terminals kept by a remote daemon stay with their disconnected
session. Recovery in the same hub run requires the SSH account and server-key fingerprint
used by the held session. A changed server key leaves the session disconnected. Editing the host
to local prevents opening or restarting terminals on it while the session holds SSH terminals. After
reconnecting, the hub reconciles the terminals when the daemon supplies its
complete list within five seconds. An inventory timeout skips reconciliation for that
connection. A daemon replacing lost stdio terminals becomes available after a complete inventory.
If a published daemon link is lost during an automatic retry's inventory, an eligible further
retry uses the original budget and the next backoff slot. A host still eligible for SSH retries
starts a new retry loop on a later loss after recovery finishes on a live link (#1259).
See SPEC.md § 5.5.

### 5.4 Daemon Reconnect (Hub Restart)

```
Hub                        Agent (daemon, has channels)
 │── connect to UDS ───────►│
 │◄── HELLO ─────────────────│
 │── AUTH {token, hub_key} ─►│ (§ 3.1b)
 │◄── AGENT_CHANNEL_STATE ───│ (ch-1, alive)
 │◄── AGENT_CHANNEL_STATE ───│ (ch-2, alive)
 │◄── AGENT_CHANNEL_STATE ───│ (ch-3, dead)
 │◄── CHANNEL_STATE_END ─────│
 │  reconcile: adopt ch-1,2; mark ch-3 dead
 │── SPAWN (new channel) ───►│
 │◄── SPAWN_OK ──────────────│
 │  (normal operation)        │
```

### 5.5 Write-Lock Transfer

```
Client A (WRITER)           Hub                Client B (READER)
 │                           │◄── WRITE_CLAIM ──────────│
 │◄── WRITE_REQUEST {B} ────│                           │
 │── WRITE_GRANT {B} ───────►│                           │
 │                           │── WRITE_LOCK {B} ───────►│
 │◄── WRITE_LOCK {B} ───────│                           │
 │  (now READER)             │            (now WRITER)   │
 │                           │◄── RESIZE {B's fit} ─────│ (only if it differs)
 │◄── CHANNEL_SIZE ─────────│── CHANNEL_SIZE ─────────►│
 │  (draws at B's size)      │                           │
```

### 5.6 Write-Lock Holder Reloading (#846)

```
Client A (WRITER, window W)  Hub                Client B (READER)
 │  (reloads: socket closes) │                           │
 │                           │── WRITE_LOCK {null, ─────►│ (nobody types or resizes)
 │                           │    reserved}              │
 │── AUTH {token, W} ───────►│ (new socket, client A')   │
 │── ATTACH ────────────────►│                           │
 │◄── ATTACH_OK ────────────│                           │
 │◄── WRITE_LOCK {A'} ──────│── WRITE_LOCK {A'} ───────►│
 │── RESIZE {A's fit} ──────►│ (only if it differs)      │
 │  (WRITER again)           │            (still READER) │
```

Had A not come back within 10 s, B would have received `WRITE_LOCK {B}` instead.

## 6. REST API

Base: `https://127.0.0.1:<port>/api`, the port `runtime.json` records (SPEC.md § 7). While the remote
access is open, also the address given in `[access]`; "remotely" below is a request that came that way
(SECURITY.md § 2.4)
Auth: `Authorization: Bearer <token>` (except `/health`).

A bearer that is missing or malformed answers `401 AUTH_REQUIRED`, and one that is unknown,
revoked, swept or expired answers `401 AUTH_INVALID`. A bearer the hub cannot check because its
token store cannot be read answers `503 AUTH_UNAVAILABLE`: the request is still refused, but the
token was not judged, and the client should keep it and retry. The primary token (`auth.json`) is
the exception: it never expires and cannot be revoked, so the hub accepts it without the store,
compared with the value it holds. Remotely it is not: there it is one more unknown token. The header is exactly `Bearer <token>`; anything else is
malformed.

An unexpected failure answers 500. A request whose credential was accepted reads what failed; any
other reads only `{ "error": "INTERNAL_ERROR", "message": "The hub could not complete this request." }`.

Remotely, `POST /api/quit`, `POST /api/shutdown` and `PUT /api/access` answer 403
`{ "error": "NOT_ALLOWED_REMOTELY", "message" }`, before any credential is looked at.

### Pagination

Five list routes page: `GET /api/hosts`, `/api/host-groups`, `/api/launch-profiles`,
`/api/logs/hub` and `/api/logs/channels/:channelId`. All five read `limit` and `offset` through
one parser (`packages/hub/src/api/pagination.ts`), so they accept and refuse the same values:

| Parameter | Accepted | When absent |
|-----------|----------|-------------|
| `limit` | an integer from 1 to 1000 | The host, host-group and launch-profile lists answer the whole list as a plain array. The log routes serve 100 entries. |
| `offset` | an integer from 0 to 9007199254740991 (2^53 − 1) | 0 |

A value is decimal digits only. A sign, a decimal point, an exponent, whitespace, an empty value
or a parameter given twice is refused. A refused value answers `400` with
`{ error: { code: "VALIDATION_ERROR", message } }`, and the message names the parameter and its
range.

Given a `limit`, the three entity lists answer `{ data, total, limit, offset }`
(`PaginatedResponse`). The log routes always answer `{ entries, total }`. An `offset` past the end
gives an empty page, not an error. On the entity lists, an `offset` without a `limit` is checked,
then has no effect.

### Endpoints

Auth column: `●` = `Authorization: Bearer <token>` required, `○` = unauthenticated.

#### Health

| Method | Path | Auth | Response |
|--------|------|------|----------|
| GET | `/api/health` | ○ | `{ status, version, build }`, and remotely `trust_days`: how many days without use a device paired with `trust` stays paired, 0 for no end |

The route is unauthenticated, and other devices reach it through the remote access (#96), so it
reports no process details: no uptime, pid or start time. A local caller that wants the start time
reads `started_at` from `runtime.json`, as `lasterm status` does.

#### Ending the hub

| Method | Path | Auth | Body / Notes |
|--------|------|------|--------------|
| POST | `/api/shutdown` | owner | Stops the hub alone. The local agent keeps its terminals for the next hub. `lasterm stop` |
| POST | `/api/quit` | owner | Stops the local agent first, and its terminals end, then the hub. The desktop's **Quit completely**, `lasterm quit` |

Only the hub's owner may end it (#142, SPEC.md § 3.3): both routes take the owner token and a
loopback connection, and never answer through the remote access, whose requests all look loopback: 403
`NOT_ALLOWED_REMOTELY` before anything else is checked. The bearer token is neither needed nor enough, so a paired client can drive
the hub but never end it.

- `X-Lasterm-Owner` (required): `ownerToken` from `runtime.json`, which the hub draws anew at each
  start and compares in constant time. Only a process of the hub's OS user, on its machine, can
  read that file.
- `X-Lasterm-Client-Id` (optional; `X-Lasterm-Client` is read when it is absent): the `client_id`
  the caller's own WebSocket received in `AUTH_OK` (§ 4.1), so that the caller is not counted among
  the other clients. The desktop sends it. `lasterm stop` and `lasterm quit` have no WebSocket and
  send none, so every connected client counts.
- `?force=1`: end the hub even while other clients are connected. Any other value is not a force.

Answers, in the order the hub checks:

| Status | Body | When |
|--------|------|------|
| 401 | `{ error: "OWNER_TOKEN_REQUIRED", message }` | `X-Lasterm-Owner` is missing or is not this hub's. Checked first, so a request that also comes from off loopback gets this one |
| 403 | `{ error: "LOOPBACK_REQUIRED", message }` | The connection does not come from `127.0.0.0/8`, `::1` or `::ffff:127.0.0.1` |
| 501 | `{ ok: false, error: "QUIT_UNAVAILABLE", message: "Quit is unavailable" }` | `/api/quit` only: this hub has no quit to run, no quit lifecycle or no session layer and so no agent to stop (#538). Nothing was begun, and no teardown follows |
| 409 | `/api/shutdown`: `{ others }`. `/api/quit`: `{ others, message }` | `others` WebSocket clients besides the caller are connected, and the request has no `?force=1`. Nothing was stopped. Once a quit has begun, `/api/quit` skips this check: a second request joins that quit and gets its answer |
| 200 | `/api/shutdown`: `{ ok: true }`. `/api/quit`: `{ ok: true, message, override?, stdout?, stderr? }` | `/api/shutdown`: always, past the checks above. `/api/quit`: the stopper confirmed the local agent stopped (`message`: "Local agent stopped; hub is shutting down"), or found none running ("No local agent was running; hub is shutting down", #871) |
| 503 | `/api/quit`: `{ ok: false, message, override?, stdout?, stderr? }` | The stopper did not confirm that the local agent stopped; `message` says why. The hub tears down all the same |
| 500 | Fastify's error | `/api/quit` threw before it scheduled any teardown, for instance on a quit asked before startup finished |

After a 200, `/api/shutdown` closes the hub's listener and its connections to agents, closes its
databases, withdraws `runtime.json` and exits 0. The local agent daemon keeps running, and its
terminals with it: the next hub takes them back (§ 5.4). A shutdown that arrives during a quit
joins that quit instead of running a teardown of its own.

`/api/quit` first latches the hub, so that no session starts or reconnects from then on. It then
runs the local agent's own stopper, `lasterm-agent --stop` for the agent's socket, bounded at
12 s. The stopper checks the daemon's identity record before stopping it, and the daemon's
terminals end with their process trees. Its exit status decides (SPEC.md § 3.2): 0 when it stopped
the agent, or found none running, the record of one that is gone included; anything else is not
confirmed. Only then does the hub answer, 200 or 503. `stdout` and
`stderr` carry the stopper's output, its last 8 KiB each, when it printed any. `override: true`
records that the request carried `?force=1`, not that a person confirmed anything. Once the answer
is sent, the hub tears down as `/api/shutdown` does, and exits 0 after a 200 and 1 after a 503.
The local agent can serve more than one local hub of the same OS user (#127), and the terminals
of every hub it serves end. With the agent and the hub gone, nothing holds their executables open any
more, which is what an update needs.

What the callers do with the answers:

- `lasterm stop`: on a 409, prints the count and exits 1. `--force` sends `?force=1`.
- `lasterm quit`: on a 409, asks on a terminal for `quit` to be typed and sends the request again
  with `?force=1`, and refuses when there is no terminal to ask on. After a 200, a 503 or an answer
  that never came, it waits up to 15 s for this hub, by its `instanceId`, to withdraw
  `runtime.json` and exit. A second 409, any other 4xx, a 501 or a 500 began nothing, and it says
  so without waiting.
- The desktop's **Quit completely**: on a 409, asks in a native dialog before sending the request
  again with `?force=1`. After a 200, a 503 or an answer that never came, it waits for the hub to
  go, as `lasterm quit` does.

#### Hosts

A write to the hosts or their groups, here and under SSH Config Import and Host Groups, sends
every client `HOSTS_CHANGED`; § 4.18 lists which.

`POST /api/hosts`, `PUT /api/hosts/order`, `PUT /api/hosts/:id`, `PUT /api/hosts/:id/welcome`,
`PUT /api/hosts/:id/profiles/:profileId`, and the two profile `PATCH` routes under Configuration,
answer 400 `VALIDATION_ERROR` `"body must be an object"` for a body that reaches them as anything
but an object: none, `null`, an array or a scalar (#798). What Fastify's own parser refuses
before, such as an empty body sent as `application/json`, keeps Fastify's 400. The connection
routes (`connect`, `reconnect`, `disconnect`, `agent/stop-keeping`, `agent/replace`) are not among
them: they read no body, or `null`, as an empty one.

For a disconnected host with a pending SSH migration, `POST /api/hosts/:id/connect`
with `daemon_only: true` returns 202 followed by a WebSocket `ERROR` with code
`HOST_BUSY` before dialing SSH.
Enable the remote agent and choose Reconnect to check the reservation. After the
migration completes, `daemon_only` reaches only the recorded private socket, on its
verified route.

| Method | Path | Auth | Body / Notes |
|--------|------|------|--------------|
| GET | `/api/hosts` | ● | `Host[]`, or a page with `?limit=&offset=` (see Pagination) |
| POST | `/api/hosts` | ● | CreateHost → `Host` (201) |
| PUT | `/api/hosts/order` | ● | `{ group_id, host_ids }` → 204: the hosts named, in that order, into that group (`null`, or `group_id` left out: none). 400 `VALIDATION_ERROR` for `host_ids` that is not a non-empty array of strings, a `group_id` neither a string nor `null`, or one that names no host group (#798). An id that names no host moves nothing; the others still move |
| GET | `/api/hosts/:id` | ● | `Host` |
| PUT | `/api/hosts/:id` | ● | UpdateHost → `Host` (partial update: each field sent replaces the stored one). 409 `CONFLICT` for a label in use |
| DELETE | `/api/hosts/:id` | ● | `?force=true\|false` → 204, no body. Admission in order: 404 `NOT_FOUND` if absent; 400 `VALIDATION_ERROR` for another `force`; 409 `HUB_QUITTING`; 409 `HOST_BUSY` while stopping, acquiring a connection, starting a terminal or attaching a local daemon; 409 `TRANSFERS_RUNNING` `{ transfers }` when `transfersOn(hostId)` counts uploads Disconnect would stop (preparation, operations in flight, folder creation, or a source present and files queued, sending or verifying; § 4.19), regardless of `force`. An upload whose remaining files only wait on a conflict answer is not counted; its rows are deleted with the host. Then 409 `TERMINALS_WOULD_END` `{ terminals, unreachable? }` unless `force=true`, when terminals have not ended. Counts come from this hub's tracked, non-dead terminals; `unreachable` is present only when positive and equals `terminals` when no agent is connected. Nothing changes on refusal. Once admitted, synchronously sends DESTROY for each such terminal if connected, reports it `dead` / `killed` under its own session, cancels reconnects, closes the connection and session, deletes dependent rows and the host, drops cached secrets and announces `HOSTS_CHANGED` before answering. It does not wait for the agent; see Host deletion below (#910). Hosts reached through this host lose their pinned target and jump keys and their jump is unset: their next connection is direct, with no pinned key |
| POST | `/api/hosts/:id/duplicate` | ● | → `Host` (201). The copy takes a free `<label>-copy`, `-copy-2`… label and the host's settings, jump, elevation, OS and the default profile its user chose (#802) included, and goes into its group right after it, renumbering that group's `sort_order` (#746). Its pinned host key, jump key and agent hash are not copied: its first connection treats them as a new host's. 400 `VALIDATION_ERROR` for the local host or an unknown id |
| PUT | `/api/hosts/:id/welcome` | ● | `{ channel_id }` → `{ ok: true }`. 404 for an unknown channel, 400 `VALIDATION_ERROR` for one of another host |
| DELETE | `/api/hosts/:id/welcome` | ● | 204 |
| POST | `/api/hosts/:id/agent/replace` | ● | `{ force?: boolean, stop_transfers?: boolean }` → `{ replaced: true, message }`. Stops the remote daemon serving this host, ending every terminal it holds, so the next connection starts the agent this hub carries (#456). Once the stop is confirmed, every terminal this hub held there is reported dead with `end_reason: "stopped"` (§ 4.7, #599). The daemon gets STOP over the hub's own connection (§ 3.17): while other hubs hold terminals there it refuses, and the answer is 409 `{ error: { code: "OTHER_HUBS_HOLD_CHANNELS", message, other_owner_channels? } }`; the same request with `force: true` ends those too. One the STOP cannot reach is stopped with its own `--stop`. 409 `HOST_BUSY` while another Replace holds the host (`SessionManager.replaceAgent`). A displaced or hub-closed connection is not replaced: `requestDaemonStop` classifies it as unconfirmed, and Replace answers 409 `AGENT_NOT_REPLACED`. 409 `AGENT_NOT_REPLACED` when nothing was stopped for another reason, 400 `VALIDATION_ERROR` for a `force` that is not a boolean, 404 for an unknown host. While uploads to the host or downloads from it run (§ 4.19), 409 `TRANSFERS_WOULD_STOP` `{ transfers, downloads? }` (`downloads`: how many of `transfers` are downloads, present when positive) until `stop_transfers: true`, which interrupts them once the STOP is over, answered, unanswered within its wait, or not sent; an `OTHER_HUBS_HOLD_CHANNELS` or other error answer stops nothing and leaves them running (#1102); not `force`, which is about other hubs' terminals. On the local host it ends nothing, and ignores `force`: it does now what the hub does by itself (§ 3.17, #805), stopping an agent older than the hub that holds none of its terminals and starting the one beside the hub, `{ replaced: true, message }`; otherwise 409 `AGENT_NOT_REPLACED`, whose message says why (no agent connected to this hub, one not older, one still holding this hub's terminals, other hubs holding some there, a terminal starting) |
| GET | `/api/hosts/:id/agent-environment` | ● | `?mode=inherit\|minimal` (default `inherit`) → `{ mode, os, env }`: the variables a terminal on this host would start with in that mode, before any profile changes them, asked live of the agent over ENV_QUERY (§ 3.18) and answered with `Cache-Control: no-store` (#576). Never stored, never logged, names included. 409 `HOST_NOT_CONNECTED` when no agent of this host is connected to this hub, 504 `AGENT_TIMEOUT` after 5 s without an answer, 400 `VALIDATION_ERROR` for another mode, 404 for an unknown host |
| POST | `/api/hosts/:id/connect` | ● | `{ client_id?, daemon_only? }` → 202 `{ status: "connecting", ended: 0 }`, or 200 `{ status: "connected" }` when it is already. Connects an SSH host and readies its agent, without starting a terminal (#648): the first connection of a terminal, less the terminal, through the same SPAWN acquisition, so a SPAWN, a restart or an attach meanwhile waits for it rather than dial again. What a remote daemon still holds is taken up; on stdio, terminals a lost link left waiting start again under their ids. It answers at once. A new connection announces `starting`, then `active` when it is published or `closed` or `disconnected` if it fails. A daemon published before reconciliation can still become `disconnected` if its inventory fails. When Connect joins a retry that is already checking its inventory, it waits with the retry's current status. Its questions (host key, passphrase, agent binary) go to the window `client_id` names, the id its `AUTH_OK` gave it, or else to the first window connected; a failure is an `ERROR` sent to that window, as for a SPAWN. A pending automatic reconnect gives way to Connect. When the retry is already checking the inventory of a daemon that would replace lost stdio, Connect joins the retry if the host still requests a daemon. With No saved, Connect starts a fresh stdio attempt. `daemon_only` (connect only; a boolean, else 400 `VALIDATION_ERROR`; reconnect and disconnect ignore it) is the host menu's "Keep the agent left here and connect" (#701): 409 `DAEMON_NOT_POSSIBLE` while the host's stored `os` is unknown (a Windows host is reached through the relay, #755); 200 `connected` for a host already connected through its daemon, storing nothing; 409 `NO_DAEMON_CONNECTION` for one connected otherwise; 409 `HOST_BUSY` while another connection is being made, which it never joins. Otherwise the connection reaches a daemon already running there and nothing else: no deploy, no launch, no agent on stdio. A socket seen silent, or a relay that finds nothing listening (where the server refuses socket forwarding or cannot say what listens, #755), fails it with `ERROR` `NO_AGENT_RUNNING`; a relay that reaches the daemon connects it; a relay that fails (the socket refusing the account, a busy endpoint, an agent this hub cannot verify or one older than the relay; never the bare `lasterm-agent` of PATH), with `DAEMON_UNREACHABLE`; a daemon refusing this hub's AUTH, with `AGENT_REFUSED_HUB`; a list not sent within 5 s, with `DAEMON_UNREACHABLE`; a destination edited meanwhile, with `HOST_CHANGED`. Once the daemon has listed what it holds, the hub stores `ssh_remote_daemon: true`, announces `HOSTS_CHANGED`, and only then announces the host `active` and takes up its terminals: until then another connect is refused and a terminal open waits. A failure stores no setting (`ssh_remote_daemon` stays as it was; the shells the agent's HELLO named may be recorded, as on any connect); one after Yes was stored, a storage error while the terminals are taken up, closes the connection and puts the setting back. That connection has no agent path, so a STOP it cannot send is not followed by `--stop` |
| POST | `/api/hosts/:id/reconnect` | ● | `{ client_id?, force? }` → 202 `{ status: "connecting", ended }`. Closes the host's connection, then connects as above. A remote daemon keeps its terminals, taken up on the new connection. An agent on stdio ends with its connection, and its terminals with it (`end_reason: "stopped"`, § 4.7): unless `force` is `true`, the hub does nothing and answers 409 `{ error: { code: "TERMINALS_WOULD_END", message, terminals } }` with how many, for the client to ask its user and send `force: true`; with uploads to the host or downloads from it running as well (§ 4.19), `transfers` counts them in the same answer, and `downloads`, present when positive, how many of them are downloads. Transfers alone answer 409 `TRANSFERS_WOULD_STOP` `{ transfers, downloads? }`; `force: true` interrupts them. With no connection up there is nothing to close and nothing ends |
| POST | `/api/hosts/:id/disconnect` | ● | `{ force? }` → 200 `{ status: "disconnected", ended }`. Closes the host's connection, and stops any reconnect waiting or under way. A remote daemon's terminals keep running on the host, their session `disconnected`, as after a hub restart. On stdio they end (`end_reason: "stopped"`) and the session closes; 409 `TERMINALS_WOULD_END` as for reconnect until `force: true`, and `TRANSFERS_WOULD_STOP` likewise while uploads to the host or downloads from it run (§ 4.19). The hub then marks the host disconnected by its user (`disconnected_by_user`, § 4.6, § 4.7) and does not reach for it again by itself: no reconnect after a lost link or a keepalive, none for a window attaching to its terminals (answered from the spool, `cached: true`), and no start marked `automatic` (§ 4.4), until someone acts on it: connect, reconnect, a new terminal there, or a terminal restarted there (SPAWN, or `POST /api/channels/:id/restart`). Kept in memory only: a hub restart forgets it, and reaches the host as it always did. A host with nothing connected, nothing connecting and no session answers 200 `ended: 0` and is not marked |
| POST | `/api/hosts/:id/agent/stop-keeping` | ● | `readStopKeepingBody` accepts `{ end_terminals?: boolean, force?: boolean, stop_transfers?: boolean }`; `SessionManager.stopKeepingAgent` tries to stop the remote daemon the host is connected through, and stores No after the attempt. 200 `{ outcome: "stopped", ended, host }` or `{ outcome: "disabled_not_stopped", message, host }`, with the saved host in the GET host shape. Admission and refusals are listed below |
| GET | `/api/hosts/:id/profiles` | ● | The host's profile menu (query: `?os=linux\|darwin\|windows`): `LaunchProfile[]`, its default profile first, each with the host's `override_type` and `set_by_user` when it has one (`true` for the user's, `false` for one the hub made from what the host's agent reported, #802) |
| PUT | `/api/hosts/:id/profiles/:profileId` | ● | `{ override_type: "pin" \| "hide" \| "default", sort_order? }` → 204. `sort_order` is a safe integer, or `null` for none (the profile's own order), else 400 `VALIDATION_ERROR` and nothing is stored (#798). The override is the user's: a `default` set here replaces the host's, and no HELLO of its agent replaces it (#800). Edit Host's Default Shell and Settings › Profiles › "Set as Default" both send it (#802). An override that leaves the host without a default (the user's default turned into a pin, or hidden) gives it back the one the hub marks for its agent's default shell, at once |
| DELETE | `/api/hosts/:id/profiles/:profileId` | ● | 204. Removing the user's default is Edit Host's "Automatic": the host gets back at once the default the hub marks for the default shell its agent last reported, when that profile exists and is not hidden (#802) |

**Connect during a manual inventory (#1260).** Ordinary Connect returns 202 while a published
SSH daemon is still listing its terminals for a Connect, Reconnect, or terminal open. It joins
the current acquisition and returns 200 on a new request once the connection is ready. An
involuntary transport failure during inventory produces one `SSH_CONNECT_FAILED` per window
with a pending host connection request. A daemon's AUTH refusal keeps its existing notification.
Reconnect replaces the acquisition after the usual confirmations. The cancelled host requests
settle quietly and a pending terminal open receives its request-correlated failure.

**Host deletion (#910).** The hub does not wait for the agent. DESTROY is written to the
connection, and the connection is closed in the same turn. A DESTROY still in the hub's send
queue at that moment, held back by back-pressure, is discarded by the close; one the agent
receives but cannot carry out keeps its terminal. On stdio the end of the connection makes the
agent try to end every terminal (`destroy_all`), and a shell it could not stop is reported, not
ended. On a daemon such a terminal keeps running until a later connection of this hub to that
daemon reports it and the hub DESTROYs it as unknown, its row being gone, or until the daemon
stops. Such a connection needs a host of this hub that reaches that daemon, for example the same
machine added again; the delete removes the one that did. A daemon holding terminals does not
exit on its own: it exits only with no terminal and no hub. Nothing is sent to `unreachable`
terminals, which likewise may keep running. For an SSH host, connecting it first may reach them;
its current daemon setting decides whether it reaches that daemon. One `force` both asks
reachable terminals to end and leaves unreachable ones. The count belongs to the request that
reported it; a forced retry ends what is there at its own time. There is no promised order of
arrival between `HOSTS_CHANGED` over WebSocket and the HTTP answer.

`SessionManager.stopKeepingAgent` admits requests in this order: 404 `NOT_FOUND`,
400 `NOT_SSH_HOST`, 409 `HUB_QUITTING`, 409 `HOST_BUSY` (stop or acquisition),
409 `HOST_NOT_CONNECTED`, 409 `NO_DAEMON_CONNECTION` (connected over stdio), 409 `HOST_BUSY`
while a terminal start or Restart there waits for its SPAWN's answer, then what the daemon's list
forbids (#701): 409 `AGENT_INVENTORY_UNKNOWN` when it has not listed what it holds, and 409
`OTHER_HOST_TERMINALS` while it holds a live terminal another host record of this hub tracks.
Replace answers these two the same way, and 409 `TERMINALS_SHOWN_ENDED` while the daemon holds
terminals this hub shows as ended, which Replace does not count.
`readStopKeepingBody` takes an absent or `null` body as empty, and rejects any other
non-object body or a non-boolean consent field with 400 `VALIDATION_ERROR`. Its consent
fields are optional; unknown fields are ignored.

The operation's refusal answers change nothing: 409 `TERMINALS_WOULD_END` carries
`error.terminals`, this hub's live terminals filed under that host plus the terminals the daemon
holds that this hub shows as ended, until `end_terminals: true`; 409 `TRANSFERS_WOULD_STOP` carries `error.transfers`, the uploads to the
host and downloads from it that would stop (§ 4.19), and `error.downloads`, present when positive, how many are downloads, until `stop_transfers: true`, which interrupts them once the daemon
has not refused the STOP: an `OTHER_HUBS_HOLD_CHANNELS` answer leaves them running (#1102). The daemon
ends every terminal it holds: those another host record tracks refuse the stop instead, a SPAWN
not yet answered makes it wait, and one its 10 s wait gave up on leaves the daemon's list unknown
(`AGENT_INVENTORY_UNKNOWN`) until the host is reached again (#701). A STOP refusal answers
409 `OTHER_HUBS_HOLD_CHANNELS` with `error.other_owner_channels` when known.
A forced retry sends a forced STOP. When no STOP can be written, only a forced request goes on to
the agent's own `--stop`, over SSH: without a refusal, nothing says whether other hubs hold
terminals there.

`stopKeepingAgent` stores No only after the stop outcome. A confirmed stop closes
that host's session and ends the channels filed under it with `end_reason: "stopped"`. An
unconfirmed stop stores No, releases the connection, and publishes `disconnected`
with `disconnected_by_user`; its message says the agent may still be running.
A failed save answers 500: a confirmed stop still ends the session; an unconfirmed
stop keeps the connection as it is. Quitting during the wait saves nothing.

`registerHostCrudRoutes` validates PUT `ssh_remote_daemon` as boolean or null.
A PUT carrying `ssh_remote_daemon` or `os` that turns the host's effective Yes into No
while this hub is connected to it through a daemon answers 409 `DAEMON_CONNECTED`; use
stop-keeping to revoke it. A PUT carrying neither field is not checked, a change of
`type` included.

The three connection routes answer alike when they refuse: 404 `NOT_FOUND` for an unknown host,
400 `VALIDATION_ERROR` for a body that is not an object, a `force` that is not a boolean or a
`client_id` that is not a ULID (`readHostConnectionBody`, `api/host-connection.ts`), 400
`NOT_SSH_HOST` for the local host, which has no connection to act on, and 409 `HUB_QUITTING`
while the hub quits. `SessionManager.connectHost`, `reconnectHost` and `disconnectHost`
refuse with 409 `HOST_BUSY` while Replace holds the host, before changing its user-disconnect
state. Connect reads `client_id` only.

While Replace holds the host, `SessionManager.restartChannel` and `closeSession` also refuse
a Restart or DELETE session that starts then with 409 `HOST_BUSY`. A Restart already under way
that reaches its SPAWN while Replace still holds the host sends none and answers 503, as any
Restart that did not start does (`HOST_UNREACHABLE` when its host is away, `RESTART_FAILED`
otherwise); one that resumes after Replace has released the host goes on. `registerHostCrudRoutes` refuses DELETE host
and PUT carrying `ssh_remote_daemon` or `os` with the same error; a label-only PUT can save.
`requestDaemonStop` treats DISPLACED, a hub-issued close, and a close while quitting as
unconfirmed, so none of those closes lets Replace end channels as `stopped`.

If explicit Connect or Reconnect requests are waiting for an implicit terminal opening that
fails on an installed-relay digest mismatch, eligible requests share one verified retry to
the recorded direct Linux SSH endpoint. Each request receives its usual HTTP acknowledgement.
If the retry fails, each participating connected window receives one failure notification.
The original terminal-open answer remains tied to its request. A connected host alone does not
confirm terminal recovery. When inventory is incomplete, a correlated Attach reply from the same
authenticated daemon can confirm the requested retained terminal. Each unconfirmed terminal keeps
its cached output (#1297).
The temporary Linux relay confirms absence only if it exits with status 3 after reporting
both its start and no listener. Connect and Reconnect report `NO_AGENT_RUNNING` in that case.
An incomplete absence report returns `DAEMON_UNREACHABLE`.

#### SSH Config Import

| Method | Path | Auth | Body / Notes |
|--------|------|------|--------------|
| GET | `/api/ssh-config` | ● | `{ entries, has_include }` — parses `~/.ssh/config`: one entry per alias, each field the first value in file order across the parts that apply to it, `Host *` included, as ssh takes it; `identity_file` is the first usable one, as for the import below, `hostname` stays as written, no default is filled in but port 22, `Match` is not evaluated and `Include` not followed (#1038). 404 `NOT_FOUND` when there is none |
| POST | `/api/hosts/import` | ● | `{ entries: { name, label, sshRemoteDaemon?: boolean \| null }[] }` (the key is camelCase) → `Host[]` (201). An entry is stored as `key` with the path of its first usable `IdentityFile` (not `none`, no `%` or `${` token, an existing file), as `agent` when it has none, whether or not an SSH agent answers at import time (#917, #1038). 409 `CONFLICT` with `error.conflicting_labels` when a label is in use, and nothing is created; 400 `VALIDATION_ERROR` for a `name` not in `~/.ssh/config` |

#### SSH Keys

The private keys in `~/.ssh` of the hub's user, or in a directory below it named by `dir`. A `dir`
that leaves `~/.ssh` answers 400 `INVALID_PATH`.

| Method | Path | Auth | Body / Notes |
|--------|------|------|--------------|
| GET | `/api/ssh-keys` | ● | `?dir=` → `{ path, entries }`, each `{ name, type: "directory" \| "key", items?, algorithm?, bits?, fingerprint?, encrypted?, mtime? }`. Public keys, `config`, `known_hosts` and `authorized_keys` are left out |
| POST | `/api/ssh-keys` | ● | multipart: an optional `dir` field, then the key file (`dir` must come first) → `{ name, algorithm?, bits?, fingerprint?, encrypted?, mtime? }`, stored mode 600. 400 `NO_FILE`, `INVALID_FILENAME` or `INVALID_KEY`; 413 `FILE_TOO_LARGE` over 100 KB; 409 `DUPLICATE` |
| DELETE | `/api/ssh-keys` | ● | `?name=&dir=` → 204. 400 `MISSING_PARAM` without `name`, 404 `NOT_FOUND` |

#### Sessions

| Method | Path | Auth | Body / Notes |
|--------|------|------|--------------|
| GET | `/api/sessions` | ● | `Session[]`, the sessions that are not closed, oldest first (query: `?host_id=X`). `?all=true` lists every session the hub keeps, closed ones included (STORAGE.md § 3.3); `all` other than `true` or `false` → 400 `VALIDATION_ERROR` |
| GET | `/api/sessions/:id` | ● | `Session` (includes channels) |
| DELETE | `/api/sessions/:id` | ● | `?force=true\|false` → 204 (close). While uploads to the session's remote host or downloads from it run (§ 4.19), 409 `TRANSFERS_WOULD_STOP` `{ transfers, downloads? }` (`downloads`, present when positive: how many are downloads) and nothing is done, until `force=true`, which interrupts them; any other `force` 400 `VALIDATION_ERROR`. Sends DESTROY for each non-dead terminal when its agent is connected, before closing or stopping that connection (#910; the delivery caveats of Host deletion apply). Its terminals end `killed` (§ 4.7) and the hub lets go of the host's agent: a daemon older than the hub, which then holds none of its terminals, gets STOP without `force` (§ 3.17, #805), and the next terminal there starts the current agent |

#### Channels

| Method | Path | Auth | Body / Notes |
|--------|------|------|--------------|
| GET | `/api/channels` | ● | `Channel[]`, each with `display_title` and `host_id` (query: `?host_id=X` or `?session_id=Y`). A dead channel the hub ended itself carries `end_reason`: `"killed"` or `"stopped"` (§ 4.7, #592) |
| GET | `/api/channels/:id` | ● | `Channel`, with `display_title`, and `end_reason` as in the list |
| PATCH | `/api/channels/:id` | ● | At least one of `{ title?, group_id?, icon?, shell?, args?, cwd?, direct_process? }`, and no other key → `Channel`. A `null` clears `title`, `group_id`, `icon`, `shell` or `cwd` |
| POST | `/api/channels/:id/restart` | ● | Restart a channel: a live one is ended (DESTROY) and started again under its id, and its end is not reported unless the restart fails, with an agent that orders that end before its answer (§ 3.2); a dead one is started again → `{ channel_id }`. A terminal that only shows saved output after an SSH daemon migration returns 409 `CHANNEL_NOT_REUSABLE`. Returns 409 `HOST_BUSY` while switching transports would interrupt a transfer or another terminal launch, or while the host's agent is being stopped; 503 while a SPAWN or another restart is already starting it (§ 4.4); 503 `{ error: { code: "HOST_UNREACHABLE", message, host_id, host_status } }` while the hub is reconnecting its host, or when the host dropped while it started (§ 4.4, #605). Restart waits for an inventory already in progress before deciding whether the old terminal needs to end. Without an inventory to wait for, it refuses immediately while the host is reconnecting. Other failures return 503 `RESTART_FAILED`; 500 `RESTART_ERROR` when the restart threw |
| DELETE | `/api/channels/:id` | ● | `{ ok: true }`. A live channel is ended, and stored `dead` with `end_reason: "killed"`. A dead one is removed with its output: `{ ok: true, purged: true }`, answered once its row is gone; the output follows in the spool GC's bounded batches (STORAGE.md § 7.2). 409 `{ error: { code: "CHANNEL_STARTING", message } }` while a SPAWN or a restart is starting it again (§ 4.4) |
| DELETE | `/api/channels/dead` | ● | Remove all dead channels, or a host's with `{ host_id }` → `{ ok: true, purged, purged_ids }`: the count and the ids of the channels the hub deleted, chosen when it handled the request; a client removes exactly those. A dead channel a SPAWN or a restart is starting again is left out (§ 4.4). Their output as above |
| DELETE | `/api/channels/dead/named` | ● | Remove the dead channels among `{ channels: [{ id, end_id? }] }`, with the answer above. It ends none: one that runs again or is being started again is left as it is, and so is one whose recorded end is not the `end_id` given, which ended again since; an unknown id is passed over (#1394). 400 `VALIDATION_ERROR` when `channels` is not such a list. A hub without this path answers 404 and deletes nothing |

#### SSH Ports

Authenticated routes under `/api/hosts/:id/ssh-ports` manage local TCP forwarding
for one saved SSH host.

| Method | Suffix | Result |
|---|---|---|
| GET | none | 200, array of rule views |
| POST | none | 201, new rule view |
| PATCH | `/:ruleId` | 200, updated rule view |
| DELETE | `/:ruleId` | 204 |
| POST | `/:ruleId/test` | 200, dated TCP result |

POST requires `local_port`, `remote_host`, `remote_port`, and `enabled`.
PATCH updates a nonempty subset of those fields. Both port numbers are integers
in 1–65535. A rule view adds `id` and `status`, which is `disabled`, `waiting`,
`reconnect_required`, `starting`, `listening`, `port_in_use`, or `listen_failed`.
A route awaiting explicit renewal reports `reconnect_required` regardless of the
saved enable choice. Invalid fields return 400, an absent host or rule returns
404, a Local host returns 409, and a port claimed by another enabled rule returns
409 with `SSH_PORT_CLAIMED`. The hub binds only to `127.0.0.1`.

The terminal's Reconnect banner sends `resume_terminal: true` in the
`POST /api/hosts/:id/connect` body when it needs to connect a disconnected
host before attaching. This preserves the saved forwarding authority.
`resume_terminal` is optional and must be a boolean when supplied.

Test accepts an empty JSON object or a request without a body and Content-Type.
Its response has `result` (`connected`, `failed`, or `unavailable`),
`checked_at` as a UTC ISO timestamp, and an optional `diagnostic`.
Diagnostics include `forwarding_denied`, `destination_failed`, `timeout`,
`busy`, `other`, `stale`, and `reconnect_required`. Test uses the saved remote
destination. A result from a retired transport or edited rule reports `stale`
when the rule still exists. Listening status measures the local bind. A test
measures opening one TCP channel to the destination.

When a saved route edit interrupts listening ports, the hub sends one
`ERROR` message with code `SSH_PORTS_ROUTE_CHANGED` and the affected
`hostId` to connected windows for the route-change notice.

#### Host Files

The files of the host a terminal runs on (#832), for any authenticated client, a reader of the
terminal included; a new folder only from the window holding its write lock.

A listing and a stat go to the host's agent first when it is connected and says `files` (§ 3.22,
#1201): it gives each entry its mode or Windows attributes, its owner and its group. Its
`NOT_FOUND`, `NOT_A_DIRECTORY` and `PERMISSION_DENIED` settle the request. Anything else (no such
agent, an older one, a failure without a verdict, a closed connection, an answer that does not
read, or no whole answer within 15 s, all the agent requests of one listing or stat together)
leaves the request to the hub's own ways, below, which also serve the home, the free space, a new
folder, the environment, uploads and downloads. Once the agent has failed one request of a listing
without a verdict, that listing's other requests (the home after a fallback folder) skip it.

The hub's own ways: the local host through the hub's own file system, as the hub's OS user, which
is the one the local agent runs terminals as; a remote host over SFTP on the hub's own SSH
connection to it, or over SSH commands where the server offers no SFTP (`sftp_unavailable`, § 4.7)
or where SFTP failed without a verdict. They read no owner, group or Windows attributes. A dead
terminal's host is browsed as a live one's: through its agent while that is still connected. Uploads are in § 4.19 and below (Transfers).

| Method | Path | Auth | Body / Notes |
|--------|------|------|--------------|
| GET | `/api/channels/:id/files` | ● | `?path=&hidden=` → `{ path, entries: [{ name, kind, size, mtime, mode, attributes, owner, group, link_target?, link_kind? }], truncated, start?, fallback_problem? }`. Without `path` (or with an empty one), the folder a panel opens at when the terminal's own folder is unknown or not followed (below), with `start`. `hidden=1` or `true` lists the entries whose name starts with `.`; `0`, `false` or nothing leaves them out. Folders first, links to folders among them, then by name; at most 5,000 entries, `truncated` counting the rest (0 for a whole listing) |
| GET | `/api/channels/:id/files/stat` | ● | `?path=` (required) → `{ path, name, kind, size, mtime, mode, attributes, owner, group, link_target?, link_kind? }` |
| GET | `/api/channels/:id/files/free-space` | ● | `?path=` → `{ path, available, total }`: the bytes the account may still write on that folder's file system, and its size; `null` when the host does not say (a Windows share over SSH commands). Without `path`, the home |
| POST | `/api/channels/:id/folders` | ● | `{ path }`, header `X-Lasterm-Client-Id` → 201 `{ path }`. Creates that folder, and only it: its parent must exist and it must not. Refused with 403 `WRITE_LOCK_DENIED` unless the header names a window that holds the terminal's write lock (§ 4.5) |

Every answer carries `Cache-Control: no-store`. An entry is:

| Field | Value |
|-------|-------|
| `name` | Its name, as the host spells it; any character a name may hold, a line feed included |
| `kind` | `"file"`, `"directory"`, `"symlink"` or `"other"`, as `lstat` says: a link is not followed |
| `size` | Bytes; `null` for a folder, or when the host does not say |
| `mtime` | Last modified, ISO 8601; `null` when the host does not say |
| `mode` | The POSIX `st_mode` as the host gives it, file type and permission bits (`0o170000` and `0o7777`) unmasked, which a client spells as `ls -l` does. Through a Unix host's agent, its `lstat` mode. A Windows host over SFTP gives the bits its server makes up, which do not reflect its ACLs. `null` when the host gives none: a Windows host through its agent (which gives `attributes` instead), the local host of a hub running on Windows, a Windows host over SSH commands, a drive at a Windows root, an SFTP server that sends no permissions |
| `attributes` | A Windows entry's attributes (`dwFileAttributes`), whole, which a client spells as Windows PowerShell's `Mode` does (`d a r h s l`). Through a Windows host's agent only; `null` otherwise |
| `owner` | Who owns it, by name, through the host's agent only: the uid's name on Unix, `DOMAIN\name` on Windows (the entry's own descriptor's owner), the id itself (decimal, or `S-1-…`) when the system has no name, a name up to 5 minutes old. `null` when the agent cannot read it (a Windows descriptor it may not read), and on the hub's own ways |
| `group` | Its group, as `owner`: on Windows the descriptor's primary group, as `Get-Acl` reads it |
| `link_target` | On a link: what it holds, as the host reads it; absent when it does not say (a Windows host over SSH commands) |
| `link_kind` | On a link: what it leads to, followed: `"file"`, `"directory"`, `"other"`, or `"missing"` |

Over SSH commands, a Windows host's folder that is a reparse point (a junction, a link to a folder)
is a `symlink` whose `link_kind` is `"directory"`; a file that is one stays a `file`, since .NET
Framework does not give the reparse tag that tells a link from a cloud placeholder.

**The folder a panel opens at** (#836), a listing asked without `path`: the terminal's own folder
(#834) is the client's to ask for by its path, so the hub lists, in this order:
1. the **fallback folder**, `transfer_fallback_dir` as the cascade resolves it for that terminal (set
   globally or for its host, CONFIG_REFERENCE.md), its `${VAR}` expanded as the agent expands a launch
   profile's `cwd` before it starts a terminal there: from the variables a SPAWN of that terminal
   carries (its scopes' `env`, then its launch profile's), else from the environment of the account the
   host runs terminals as, read over SSH commands on a remote host (SFTP has no request for it) and
   from the hub's own on the local host; without regard to case on a Windows host. A variable with no
   value stays as written; `\${VAR}` is the text `${VAR}`, so on Windows the variable comes first
   (`${USERPROFILE}\Downloads`), and `\\` is one backslash, as in a `cwd`;
2. else the account's **home** on that host.

| Field | Value |
|-------|-------|
| `start` | Only without `path`: `"fallback"` or `"home"`, the folder listed |
| `fallback_problem` | Only with `start: "home"`, when a fallback folder is set but cannot be opened: why, as a sentence for the client to show (it may name the path). Its expansion is not a path, or its listing answered `NOT_FOUND`, `NOT_A_DIRECTORY`, `PERMISSION_DENIED` or `UNSUPPORTED_PATH`, or the host's variables could not be read |
| `fallback_error` | With `fallback_problem`: the same as `{ path, code, detail? }`, for a client to say in its own language. `path` is the fallback folder, expanded unless its variables could not be read (it may name the user's folders: never logged); `code` is `NOT_FOUND`, `NOT_A_DIRECTORY`, `PERMISSION_DENIED`, `UNSUPPORTED_PATH` or `VARIABLES_UNREADABLE`; `detail`, with the last two only, is what is wrong with the path, in English, or why the variables could not be read, which may hold the host's own words, in its language. A client that does not know the code, or an older hub that sends none, leaves the sentence |

A host that cannot be reached, or that failed both ways on the fallback folder, answers the error as
any listing does (`HOST_NOT_CONNECTED`, `FILE_ACCESS_FAILED`): the home is not shown in its place.
The free space without `path` stays the home's.

**Paths.** A path is absolute, with no `.` or `..` segment, and taken literally: nothing in it is
expanded, so a name may hold `$`, `%`, quotes or backticks. Every answer gives it in one form:
- **POSIX hosts** (Linux, macOS): `/…`, repeated and trailing `/` removed. A path starting with `~` or
  `$` is refused, with its reason.
- **Windows hosts**: drive-absolute (`C:\…`) or UNC (`\\server\share\…`). `C:/x` and `/C:/x`, the form
  a Windows SFTP server answers in, are `C:\x`; `//server/share/x`, and `///server/share/x` as
  Win32-OpenSSH's `realpath` answers a share, are `\\server\share\x`. The drive letter is upper case,
  `C:` is `C:\`. The path
  `/` is the host's root, which lists its drives, each a folder named `C:`: `/` + `C:` is `/C:`, so a
  name joins onto it as onto any folder. A path holding `%NAME%` text is refused with its reason: the
  hub expands no environment variable (#711). So are device paths (`\\?\`, `\\.\`), a drive-relative
  `C:x`, and a character no Windows name holds.

**A new folder is a write.** A REST request carries a token, not a WebSocket, so it names its window
in `X-Lasterm-Client-Id`, the id its `AUTH_OK` gave it (§ 4.1). The hub checks that this window is a
socket open now, authenticated with the request's own token, and that it holds the terminal's write
lock: a lock free, or held by another window, is refused (the window claims it first, § 4.5). A
missing or unknown header is refused the same way.

**Errors** answer `{ error: { code, message } }`. The message is the client's to show, and may name
the path; the hub logs neither, at any level.

| Status | Code | Meaning |
|--------|------|---------|
| 400 | `VALIDATION_ERROR` | A channel id that is not a ULID, `path` given twice or over 4,096 characters, `hidden` another value, a body that is not `{ path }` |
| 400 | `UNSUPPORTED_PATH` | A path in none of the forms above; the message says why. Also a new folder at a root |
| 403 | `WRITE_LOCK_DENIED` | A new folder from a window that does not hold the write lock, or that the request may not speak for |
| 403 | `PERMISSION_DENIED` | The host's account may not read the folder, or write in it |
| 404 | `CHANNEL_NOT_FOUND` | No terminal of this hub has that id |
| 404 | `NOT_FOUND` | Nothing at that path, or no folder to create the new one in |
| 409 | `NOT_A_DIRECTORY` | A listing or a free space of a path that is not a folder, or a new folder in one |
| 409 | `ALREADY_EXISTS` | A new folder where something exists already. SFTP version 3 has no status for it, and OpenSSH and Win32-OpenSSH both answer "Failure", so after a failure the hub looks at what is there |
| 409 | `HOST_NOT_CONNECTED` | The terminal's host has no agent connected to this hub, or its connection was lost while the request was on it |
| 502 | `FILE_ACCESS_FAILED` | The host failed without saying why it should: what SFTP said, then what the SSH commands said, when both were tried (`Over SFTP: … Over SSH commands: …`) |

**How each host is reached.** The local host: Node's `fs` (`readdir` with entry types, `lstat`,
`statfs`, `mkdir`); the drives of a Windows hub are the letters whose root answers. A remote host:
- **SFTP**, one session per SSH connection, opened when first asked for, shared by every request on
  it, and closed after 60 s unused; a request is bound to the channel's life. `readdir` (whose
  attributes are `lstat`'s), `readlink` and `stat` for a link, `statvfs@openssh.com` for the free space
  where the server offers it. On a Windows host, a drive-absolute path goes as it is, `/` lists the
  drives (`C:`, `D:`), and a UNC path goes as `//server/share/…`: Win32-OpenSSH 9.5 reads
  `\\server\share` as a folder of drive C: and answers "No such file", which would say a share that
  exists is not there.
- **SSH commands**, on a POSIX host a `sh` script fed on its stdin (`sh -s`): `stat -c '%f %s %Y'`
  (GNU coreutils and BusyBox), names as Base64 of their bytes, `df -Pk`, `mkdir --`. On a Windows host
  an encoded PowerShell (`-EncodedCommand`), the path as Base64 data, .NET calls only
  (`DirectoryInfo.GetFileSystemInfos`, which lists hidden and system entries as `Get-ChildItem -Force`
  does, and `DriveInfo`), names as Base64. Either answers after the reply marker (`lasterm-reply-4d9b1f`),
  past whatever the account's shell printed first (#749).

A remote host whose OS no connection has recorded is asked once per connection, as the agent
deployment asks it (`uname -sm`, then the Windows architecture).

#### Downloads

A file of the host a terminal runs on, as a download (#840), for any authenticated client, a reader
of the terminal included; the write lock plays no part.

| Method | Path | Auth | Body / Notes |
|--------|------|------|--------------|
| GET | `/api/channels/:id/files/content` | ● or ticket | `?path=` → the file's bytes. One regular file: a link is refused, not followed |
| GET | `/api/hosts/:hostId/files/content` | ● or ticket | The same by host, for a download that outlives its terminal |
| GET | `/api/hosts/:hostId/files/tree` | ● | `?path=` → `{ path, entries: [{ rel_path, kind, size, mtime, code? }] }`: everything the folder holds, below |
| POST | `/api/channels/:id/files/content-ticket` | ● | `{ path }` → `{ ticket, expires_in: 60 }` |
| POST | `/api/hosts/:hostId/files/content-ticket` | ● | The same by host |
| POST | `/api/hosts/:hostId/files/archive-ticket` | ● | `{ name, entries, skipped }` → `{ ticket, expires_in: 60 }`: the plan of an archive, below |
| GET | `/api/hosts/:hostId/files/archive` | ticket only | `?ticket=` → the archive, one ZIP. No `HEAD` |

**The answer.** 200, or 206 for a range: `Content-Type: application/octet-stream`, `Content-Length`,
`Accept-Ranges: bytes`, `ETag: "<size>-<unit><mtime>"` (the unit of the backend's time: `ms` on the
local host, `s` over SFTP and over SSH commands on a POSIX host, `t` (100 ns ticks) over SSH commands
on a Windows host), `Last-Modified`, `Content-Disposition: attachment; filename="<fallback>";
filename*=UTF-8''<name>` (the fallback keeps the bytes 0x20 to 0x7E other than `"`, `\` and `%`, each
other character one `_`), `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`.

**Ranges** (RFC 9110 § 14): one `bytes=` range. `a-b` and `a-` with `a` inside the file answer 206
with `Content-Range: bytes a-b/size` (`b` cut to the last byte); `-n` the last `n` bytes. With a
non-empty file, `a` at or past its end, or `-0`, answer 416 with `Content-Range: bytes */size`.
Several ranges, `a` above `b`, a header that does not parse, or any range on an empty file, are
ignored: 200 with the whole file. An `If-Range` that is not the current ETag byte for byte also
answers 200 with the whole file.

**A file seen to change while it is read is never delivered whole.** The hub looks at the file
(its size and modification time) before the first byte, and again after the last: a body of at most 64 KiB is read whole
before any header and answers 409 `FILE_CHANGED` when the looks disagree; a larger one keeps its last
64 KiB until the second look agrees, and otherwise closes the connection before them, so the client
holds fewer bytes than `Content-Length` promised.

**A folder** is downloaded file by file, from its tree: every entry once, hidden ones included, with
no cap of 5,000 per folder. `rel_path` is the entry's path under the folder, `/` between names, each
name character for character as the host gives it; a folder comes before what it holds. `size` and
`mtime` are a listing's. `kind` is `file`, `directory`, `link` (listed, never entered; what the
content route refuses as `LINK_NOT_FOLLOWED`), `other` (a socket, a device…) or `unreadable`, with a
`code`: a folder that could not be listed or an entry whose kind could not be read, with the reason
of the errors below, and an entry the content route could not be asked for, with that route's own
refusal: `VALIDATION_ERROR` for an absolute path over 4096 characters, `UNSUPPORTED_PATH` for a form
it does not take (`%x%` on Windows) or a name that is no text (it holds U+FFFD; two such names may
read the same, and each is an entry). The rest of the tree goes on. An entry known to have gone since
its folder was listed is left out; where the host cannot tell that from one it refuses, as over SSH
commands on a POSIX host, it is `unreadable`.

The tree reads the host as the content route does, never through its agent. The whole request fails
when the folder itself cannot be listed (409 `LINK_NOT_FOLLOWED` when it is a link, 400
`UNSUPPORTED_PATH` for the list of a Windows host's drives), when the host is lost on the way (409
`HOST_NOT_CONNECTED`), and past 100,000 files, 200,000 entries or 64 MiB of answer (413
`TOO_MANY_ITEMS`). Once its client has left, the hub lists no other folder;
what it had already asked of the host may run to its end.

**`X-Lasterm-Download`**, 1 to 64 characters of `A-Z a-z 0-9 _ -` (400 `VALIDATION_ERROR`
otherwise), names the download a content request belongs to: the open responses of one token, or of
its tickets, with the same value count as one download. A response without it counts for itself, and
so does an archive.

**An archive** gives a browser several files and folders of a host as one ZIP. Its plan is exact:
- `name`, the archive's own: one file name of at most 255 characters, in UTF-16 units, as are the
  lengths below;
- `entries`, each `{ source, dest, kind }`: the path on the host, the path in the archive with `/`
  between names, and `file` or `directory`. A `dest` is relative (none is `C:` or starts with `C:/`),
  at most 4096 characters, without an empty, `.` or `..` name, a backslash, a control character or half a
  surrogate pair; none comes twice, and the folder each is in is an entry of the plan;
- `skipped`, each `{ source, reason }`: what the client already left out, and why, in words.

Another shape answers 400 `INVALID_PLAN`; a body over 64 MiB 413 `PLAN_TOO_LARGE`; over 100,000
files, or 200,000 entries with those of `skipped`, 413 `TOO_MANY_ITEMS`; a host that is not connected
409 `HOST_NOT_CONNECTED`.

The answer is 200, `Content-Type: application/zip`, `Content-Disposition: attachment` with the plan's
name, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, and no `Content-Length`: it is
chunked. The ZIP is not compressed, uses ZIP64 where a size, an offset or the count needs it, and has
its names in UTF-8. Every date in it is that of the download. A folder entry is written as planned,
without a look at the host; each file obeys the content route's rules (a regular file, no link,
unchanged while it is read).

A file that fails is left out, and the archive goes on. Bytes it sent before failing stay in the
stream, but not in the archive's directory: a program that goes by the directory does not see them,
one that reads the archive as a stream may extract an incomplete file. What was left out, `skipped`
included, is listed in a last entry, `LASTERM-SKIPPED.txt`, or the first of `LASTERM-SKIPPED (2).txt`,
`(3)`… that no entry of the plan has, whatever its case: one line each, the path on the host, a tab and
the reason (in English for what the hub left out), a control character written `\u000a`. There is no such
entry when nothing was left out.

After a file that failed, the hub goes on only once the host has answered it again. **A host that is
lost ends the connection before the last chunk**, so that the browser shows a failed download. A
client that leaves stops the reading: what the hub had already asked of the host may run to its end.

**Tickets** let a browser's ordinary download, which carries no header, reach the content route. A
ticket is made through the bearer for one host and one path, is used once, within 60 s, on the
content routes only and on its own host; a token holds at most 32, the oldest dropped. The route
then reads the path from the ticket, not from the query. A request with no `Authorization` header and
an unusable ticket answers 401 `TICKET_INVALID`; a request with a bearer is judged by it and leaves
the ticket unused. The token that asked is judged again when the ticket is used: a revoked or expired
one answers 401 `TICKET_INVALID`, and one the hub cannot check now 503 `AUTH_UNAVAILABLE`, the ticket
being used in both cases. An answer already open goes on. Kept in memory: a restart forgets them.
Query values reach no log (`redactUrl`).

**An archive's ticket** follows the same rules, with these differences. It is for one host and one
plan, on the archive route only, which takes nothing else: a request without one, or with a bearer,
answers 401 `TICKET_INVALID`, and a ticket it carries beside a bearer stays unused. A token has at
most 4 archives, waiting for their request, opening or being sent; one more answers 429
`TOO_MANY_ARCHIVES`, and none is dropped. A place is free again once the ticket expires unused, the
request that used it is refused, or the archive ends. Tickets of files and of archives are counted
apart.

**Errors** answer `{ error: { code, message } }` as the routes above, and also those below. A refused
credential, ticket or bearer, answers `{ error: "<code>", message }` on these routes. Once an archive
is being made, its first file included, a lost host ends the connection instead (above).

| Status | Code | Meaning |
|--------|------|---------|
| 404 | `HOST_NOT_FOUND` | No host of this hub has that id (the host form) |
| 409 | `NOT_A_FILE` | A folder, or anything else that is not a regular file |
| 409 | `LINK_NOT_FOLLOWED` | A link: what the backend can tell as one, a symlink, or over SSH commands on a Windows host a folder that is a reparse point. A Windows file that is a reparse point is read as a file |
| 409 | `FILE_CHANGED` | The file is not the one the path named a moment before, or changed while a small body was read |
| 416 | `RANGE_NOT_SATISFIABLE` | Above |

**How each host is read.** The local host: Node's `fs` on an open handle, its `ino`, `dev`, size and
time compared with the `lstat`. SFTP: OPEN, FSTAT (STAT of the path where the server does not answer
it), then up to eight 64 KiB READs at once, none asked while the client is not reading; the session
is held for the whole read. SSH commands: a `sh` script, or an encoded PowerShell calling .NET only,
prints a marker the hub chose for that read, a `size mtime` line (on POSIX by the path just after the file is opened; on Windows the open stream's length and the time by path), exactly the bytes asked
for, then a second `size mtime` line; the hub looks for the marker in the first 64 KiB, past whatever
the account's shell printed first. A client that leaves stops the read.

**Holding the host.** A download with an open response holds its host's connection as an upload
does: a gesture that would close it is refused, naming "1 download", until it is told to stop it
(`force`, `stop_transfers`), and the host is not deleted. A yes covers what runs when it is carried
out. To Disconnect, Reconnect, Stop keeping an agent, Replace or `DELETE /api/sessions/:id`, it means
that the SSH connection closes under the open responses. A file's ends short of its
`Content-Length`, and what the client saved can go on once the host is connected again, by a range
with `If-Range`. An archive with files still to read ends as a failed download, and has to be asked
for again. The local host's files are read by the hub itself: closing its session ends no download.
By itself the hub also keeps the host, rather than retire its outdated daemon (§ 3.17), while a
response is being opened and for 20 s after the last one closed, so that a folder's download finds
its host between two files. Those 20 s are in no question and delay no gesture.

#### Transfers

Uploads (#833, § 4.19): a file's bytes, and what an upload is at.

| Method | Path | Auth | Body / Notes |
|--------|------|------|--------------|
| PUT | `/api/transfers/:id/items/:item` | ● | `?offset=`, `Content-Type: application/octet-stream`, header `X-Lasterm-Client-Id` → 200 `{ acked }`. One chunk of a file, at `offset`, which must be where the host's bytes end (`acked`, as TRANSFER_PROGRESS says it). Chunks of 1 MiB, the last shorter; 4 MiB at most (413 above). Answered once the host acknowledged it. Only from the window that started the upload, named by the header and authenticated with the request's own token (403 `NOT_THE_SENDER`), and only for a file in `sending` (409 `ITEM_NOT_SENDING` with `state`, what the file is by then: `sending` when it is being sent again, this chunk being from before); 409 `OFFSET_MISMATCH` with `acked`, 409 `ITEM_BUSY` while another chunk of it is written, 400 `PAST_END` for an empty chunk or one past its size, 415 for another content type. A chunk the host failed answers its code: 409 `INTERRUPTED` (the file is `interrupted`), 502 otherwise (`failed`, with its reason) |
| GET | `/api/transfers` | ● | `?channel_id=` → `{ transfers: [{ transfer_id, channel_id, host_id, dir, on_conflict, direction: "upload", state: "running" \| "interrupted" \| "done", reason?, totals, updated_at, from_this_device, device_label? }] }`: the uploads from that terminal; without `channel_id`, every upload the hub holds, those a restart left included (#860). `interrupted`: no window sends it (it left, its connection was closed on purpose, the hub restarted); `reason`, why the last resume did not reach its host (§ 4.19). `from_this_device`: the request's credential started it, and holds its files; otherwise `device_label` names that credential, when it has a label (#837). A discarded upload is not listed |
| GET | `/api/transfers/:id` | ● | That upload, as above, with `items: [{ item_id, rel_path, kind, size, mtime?, state, acked?, outcome?, final_name?, verification?, reason?, code?, existing?, type_clash?, late? }]`; `size` and `mtime` (ms) are those of the version being sent; 404 `TRANSFER_NOT_FOUND` |
| POST | `/api/transfers/would-join` | ● | `{ channel_id, dir, items: [{ rel_path, kind, size?, mtime? }] }`, a drop as TRANSFER_START would name it → `{ upload: { transfer_id, dir, here } \| null }`: the upload that start would join as things are now (`here: true`), else an interrupted one of the same tree, from the request's credential, to another folder of the terminal's host (`here: false`, `dir` its folder); null for neither, and for a tree no start would take. Changes nothing, and is no promise: the start still checks the write lock, that of the upload's own terminal included, the host and its folder. 400 `VALIDATION_ERROR` for a `channel_id` that is no id, a `dir` empty or over 4096 characters, or `items` that is no list, or one of more than 200,000; 413 past 128 MiB |

These routes take `application/octet-stream` in their own scope, with their own body limit, rather
than the multipart limit of the other uploads. Every answer carries `Cache-Control: no-store`.
Nothing of them is logged at INFO, a chunk's route running once a megabyte; no path or name is
logged at any level. An upload whose every file is placed or skipped is forgotten 10 minutes after
its end, its record with it; one that ended with failures stays until the hub stops, and the next
hub drops its record; an interrupted one stays across restarts until it is resumed, discarded, or
7 days old (§ 4.19, #860).

#### Channel Groups (tab groups)

| Method | Path | Auth | Body / Notes |
|--------|------|------|--------------|
| GET | `/api/groups` | ● | `Group[]` (query: `?host_id=X`, required: 400 `VALIDATION_ERROR` without it) |
| POST | `/api/groups` | ● | CreateGroup → `Group` (201) |
| PUT | `/api/groups/order` | ● | `{ host_id, group_ids }` → `{ ok: true }`. 400 `VALIDATION_ERROR` for a group of another host |
| PATCH | `/api/groups/:id` | ● | UpdateGroup → `{ ok: true }` |
| DELETE | `/api/groups/:id` | ● | `{ ok: true }` |

#### Host Groups

| Method | Path | Auth | Body / Notes |
|--------|------|------|--------------|
| GET | `/api/host-groups` | ● | `HostGroup[]`, or a page with `?limit=&offset=` (see Pagination) |
| POST | `/api/host-groups` | ● | CreateHostGroup → `HostGroup` (201). 409 `CONFLICT` for a name in use |
| PUT | `/api/host-groups/order` | ● | `{ group_ids }`, every host group once → `{ ok: true }` |
| PUT | `/api/host-groups/:id` | ● | UpdateHostGroup → `HostGroup`. 409 `CONFLICT` for a name in use |
| DELETE | `/api/host-groups/:id` | ● | 204 |

#### Launch Profiles

| Method | Path | Auth | Body / Notes |
|--------|------|------|--------------|
| GET | `/api/launch-profiles` | ● | `LaunchProfile[]`, or a page with `?limit=&offset=` (see Pagination) |
| POST | `/api/launch-profiles` | ● | CreateLaunchProfile → `LaunchProfile` (201) |
| PUT | `/api/launch-profiles/order` | ● | `{ ids }` → 204. 400 `VALIDATION_ERROR` for a body that is not an object, or `ids` that are not an array of strings; nothing is reordered then |
| GET | `/api/launch-profiles/:id` | ● | `LaunchProfile` |
| PUT | `/api/launch-profiles/:id` | ● | UpdateLaunchProfile → `LaunchProfile` |
| DELETE | `/api/launch-profiles/:id` | ● | 204. 400 `LAST_PROFILE` for the only one left. A host whose default it was gets back at once the one its agent's default shell was given (#802) |
| POST | `/api/launch-profiles/import-windows-terminal` | ● | — → `{ imported, skipped, profiles }`, from Windows Terminal's `settings.json`. 501 `NOT_SUPPORTED` on a hub not on Windows, 404 `NOT_FOUND` when there is no such file |

#### Configuration

| Method | Path | Auth | Body / Notes |
|--------|------|------|--------------|
| GET | `/api/config/defaults` | ● | Layer 1 built-in defaults |
| GET | `/api/config/ui` | ● | UI behavioral config |
| GET | `/api/config/cascade` | ● | Full 4-layer cascade, the merged result included (query: `?host_id=X&channel_id=Y`) |
| PUT | `/api/config/global` | ● | `{ terminal: {...} }` → `{ ok }`. A `null` inside `terminal.env` is a removal, written `false` in `config.toml` (which has no null) and read back as `null`. A file-transfer value outside its table (CONFIG_REFERENCE.md `[terminal]`) 400 `INVALID_VALUE`, and nothing is written |
| PUT | `/api/config/ui` | ● | `{ <section>: { <key>: value } }` → `{ ok }`. A key the section does not have 400 `VALIDATION_ERROR`, a value its rule refuses 400 `INVALID_VALUE`. `transfer` is a section (#835) |
| PUT | `/api/config/appearance` | ● | `{ theme?, autoSwitch?, ... }` → `{ ok }`. `config.toml` is written once, with every key given or none |
| GET | `/api/config/elevation` | ● | Current elevation config |
| PUT | `/api/config/elevation` | ● | `{ methodLinux?, methodDarwin?, ... }` → `{ ok }`. A method the OS does not have, or an empty custom command, 400 `INVALID_VALUE` |
| GET | `/api/config/ssh` | ● | `{ trustKnownHosts, remoteDaemon }`, the `[ssh]` section |
| PUT | `/api/config/ssh` | ● | `{ trustKnownHosts?, remoteDaemon? }`, booleans → the section, as saved. Any other key or value 400 `VALIDATION_ERROR` |
| GET | `/api/config/logging` | ● | What Settings edits of `[logging]`: `{ agentFilesKept }`, the log files an agent daemon keeps (STORAGE.md § 12.1) |
| PUT | `/api/config/logging` | ● | `{ agentFilesKept }` → `{ agentFilesKept }`, as saved. A whole number from 0 (all) to 3650, else 400 `INVALID_VALUE`; any other key 400 `VALIDATION_ERROR`. Reaches each agent daemon when it next starts |
| GET | `/api/hosts/:id/profile` | ● | `{ profile: object }` — raw host Layer 3 profile |
| PATCH | `/api/hosts/:id/profile` | ● | `{ profile: object }` → `{ ok: true }` — merge into host Layer 3 profile. Each top-level key replaces the stored one, and a top-level `null` deletes it; inside `env`, a `null` is kept: it removes the variable (#576). A key that is not a profile key 400 `VALIDATION_ERROR`; then, on the profile as it will be stored, a number that is not finite or a value nested more than 32 deep 400 `INVALID_VALUE` naming its key, a stored one included (#848): a `null` for that key removes it when it is a profile key, and the host's `PUT` with a `profile_json` that leaves it out removes any other; then a file-transfer value outside its table 400 `INVALID_VALUE` |
| GET | `/api/channels/:id/profile` | ● | `{ profile: object }` — raw channel Layer 4 profile |
| PATCH | `/api/channels/:id/profile` | ● | `{ profile: object }` → `{ ok: true }` — merge into channel Layer 4 profile, checked as for a host. `transferFallbackDir` and `transferVerify`, which are the host's, 400 `VALIDATION_ERROR` unless `null` |

#### Fonts

| Method | Path | Auth | Body / Notes |
|--------|------|------|--------------|
| GET | `/api/fonts` | ● | `FontFamily[]` — the imported fonts in the config dir's `fonts/`; each file's `url` is its plain `/public/fonts/<name>` path, with no credential (#194) |
| POST | `/api/fonts` | ● | multipart, one font file → `FontFamily[]`. 400 `NO_FILE`, `INVALID_FILENAME`, `UNSUPPORTED_TYPE` or `INVALID_FILE_TYPE`; 413 `FILE_TOO_LARGE` over 10 MB; 409 `DUPLICATE` for a file name in use |
| DELETE | `/api/fonts/:family` | ● | 204: removes every file of that family. 404 `FONT_FAMILY_NOT_FOUND` |
| GET | `/api/fonts/system` | ● | `SystemFontFamily[]` — `.ttf`/`.otf` fonts installed where the hub runs (#100), with `monospace` and each face's `localNames` for `local()`. Scanned from the OS font directories at most every five minutes |

#### Themes

| Method | Path | Auth | Body / Notes |
|--------|------|------|--------------|
| GET | `/api/themes` | ● | `Theme[]` (built-in + user) |
| GET | `/api/themes/:name` | ● | `Theme` |
| POST | `/api/themes` | ● | CreateTheme → `{ name }` (201). 409 `THEME_EXISTS`, or `BUNDLED_THEME` for the name of a theme the hub ships but cannot load |
| PUT | `/api/themes/:name` | ● | UpdateTheme → `{ name }`: replaces the theme of that name, or creates it. 409 `BUNDLED_THEME` for a theme the hub ships |
| DELETE | `/api/themes/:name` | ● | 204. 409 `BUNDLED_THEME` for a theme the hub ships |

#### Wallpapers

| Method | Path | Auth | Body / Notes |
|--------|------|------|--------------|
| GET | `/api/wallpapers` | ● | `{ wallpapers: string[] }` — user wallpaper filenames; a browser signs `/public/wallpapers/<name>` with the asset token, the desktop relays it with its bearer (#194) |
| POST | `/api/wallpapers` | ● | multipart upload → `{ filename }` |
| DELETE | `/api/wallpapers/:filename` | ● | `{ ok: true }`. 404 `NOT_FOUND` |

#### Asset Token

| Method | Path | Auth | Body / Notes |
|--------|------|------|--------------|
| GET | `/api/assets/token` | ● | `{ assetToken, token }` — per-boot token a browser page appends to `/public/*` URLs as `asset_token`, since an `<img>` or `@font-face` request carries no header; the desktop never asks for it (#194) |

#### Agent Manager

| Method | Path | Auth | Body / Notes |
|--------|------|------|--------------|
| GET | `/api/agents/targets` | ● | `{ hub_version, targets }` |
| POST | `/api/agents/fetch` | ● | `{ os, arch, version? }` → 202 `{ job_id, snapshot }` or 200 `{ status: "already_cached" }`; Origin guard |
| POST | `/api/agents/prune` | ● | `{ version? }` → `{ removed }`; Origin guard |
| POST | `/api/agents/import` | ● | multipart fields `os`, `arch`, `version`, `attested`, `force?` before files `binary`, `manifest` → `{ path, version, verified }`; Origin guard |

#### Remote access (#96)

| Method | Path | Auth | Body / Notes |
|--------|------|------|--------------|
| GET | `/api/access` | ● | `{ enabled, address, port, state, reason, may_change }`. The three settings of `[access]`: a right value as the hub keeps it, a wrong one as text, an absent one as its default (`address` is then null). `state` is `off`, `open` (the hub listens; nothing says that a proxy leads there) or `blocked`, `reason` then being `{ code: "INVALID_SETTING", field, message }` (`field` is `enabled`, `address`, `port`, or `access` when that is not a section) or `{ code: "PORT_UNAVAILABLE", message }`; null otherwise. `may_change` is false remotely |
| PUT | `/api/access` | ● | `{ enabled: true, address, port }`, or `{ enabled: false }`, which leaves the address and the port as they are → the answer of GET, once the change is applied. A refused value answers 400 `{ error: "INVALID_ACCESS", field, message }` and changes nothing; a `config.toml` that cannot be read, or whose `access` is not a section, 409 `{ error: "CONFIG_FILE_DAMAGED", message }`. A change ends every connection the access carried, WebSockets without DISCONNECTED. 403 remotely |

#### Pairing

| Method | Path | Auth | Body / Notes |
|--------|------|------|--------------|
| POST | `/api/pair` | ● | — → `{ code, expires_at }` (201); max 3 active codes, then 429 `RATE_LIMIT` |
| POST | `/api/pair/verify` | ○ | `{ code, name?, trust? }` → `{ token }`. `name`, what the browser calls itself ("Edge on Windows"), becomes the token's label, "Paired from" and the address without one or with a blank one; it is a string of at most 64 characters, otherwise 400 `INVALID_NAME`, and the code can still be used. `trust: true`, taken remotely only, makes the pairing outlive the hub's restarts (SECURITY.md § 2.4); there and here, anything but a boolean, and here `true`, answers 400 `INVALID_TRUST`, and the code can still be used. 400 `INVALID_FORMAT`, 404 `CODE_NOT_FOUND`, 409 `CODE_USED`, 410 `CODE_EXPIRED`, 429 `RATE_LIMIT` for too many attempts from one address, or through the remote access as a whole |

#### Auth Tokens

| Method | Path | Auth | Body / Notes |
|--------|------|------|--------------|
| GET | `/api/auth/tokens` | ● | `{ tokens }`, each `{ id, label, created_at, expires_at, revoked_at, swept_at, last_used_at, windows, connected_since, current, trusted }`; never the hash. `trusted` is true for a pairing made with `trust`, whether or not it still works. `windows` counts the WebSockets the token authenticated that are open now, `connected_since` is when the oldest of them authenticated, null without one, and `current` is true for the token of the request |
| POST | `/api/auth/tokens/:id/disconnect` | ● | → `{ ok: true }`, also when the token has no open WebSocket, or 404 `TOKEN_NOT_FOUND` if unknown or revoked. Sends DISCONNECTED to the WebSockets the token authenticated and closes them (§ 4.1); the token is not revoked, and one that has expired gets 200 too. `primary` can be disconnected, but not remotely: 403 `NOT_ALLOWED_REMOTELY`. Each 200, 403 and 404 is recorded as `token.disconnect` (SECURITY.md § 7.1) |
| DELETE | `/api/auth/tokens/:id` | ● | → `{ ok: true }`, or 404 `TOKEN_NOT_FOUND` if unknown or already revoked. Closes the WebSockets the token authenticated (`1008 AUTH_REVOKED`). `primary` answers 409 `PRIMARY_TOKEN_NOT_REVOCABLE` and closes nothing: it is retired by replacing `auth.json` (SECURITY.md § 2.1). Every answer is recorded as `token.revoke` (SECURITY.md § 7.1) |

#### Recordings (#80)

| Method | Path | Auth | Body / Notes |
|--------|------|------|--------------|
| POST | `/api/channels/:id/recording` | Bearer | Start recording a live terminal whose host is connected: `201` with the listed row. `404 CHANNEL_NOT_FOUND`; `409 CHANNEL_NOT_LIVE`; `409 ALREADY_RECORDING` (`error.recording_id` names the open one); `409 RECORDING_CAP`; `500 RECORDING_STORAGE_ERROR` |
| GET | `/api/recordings` | Bearer | `{recordings: [{id, channel_id, host_label, title, started_at, ended_at, end_reason, cols, rows, duration_ms, bytes}], used_bytes, cap_bytes}`, newest first, without those being deleted |
| POST | `/api/recordings/:id/stop` | Bearer | End it (`stopped`); on an ended one, `200` with its row unchanged. `404 RECORDING_NOT_FOUND` |
| GET | `/api/recordings/:id/cast` | Bearer | The first part of its export, asciicast v3 (`application/x-asciicast; charset=utf-8`): the header line, then event lines `[<delay s, 3 decimals>, "<code>", "<data>"]`. Headers: `Content-Disposition: attachment; filename="lasterm-<title>-<YYYYMMDD-HHMMSS>.cast"`, `X-Lasterm-Cast-Last-Seq` (the last block at this request, 0 when none), `X-Lasterm-Cast-Lost` (bytes lost to storage errors), and `X-Lasterm-Cast-Next-Seq` while parts remain. For an open recording it first writes what is buffered |
| GET | `/api/recordings/:id/cast?from_seq=&last_seq=&lost=` | Bearer | A later part: blocks from `from_seq` up to `last_seq` (at most 4 MiB, a larger block alone), the last part ending with the lost-bytes marker when `lost` > 0. `404` when a block in range is missing (a deletion started), so a save never ends early; `400` for values that are not non-negative integers or an incomplete cursor |
| DELETE | `/api/recordings/:id` | Bearer | Discard it (ended first if open): `204`, hidden at once, its blocks deleted in bounded batches (STORAGE.md § 4.3). `404 RECORDING_NOT_FOUND` |

`GET /api/channels` rows carry `recording_id`, the terminal's open recording or null.

#### Detailed logging (#1339)

What it is, and when it ends, is in SPEC.md § 6.2. Any client that authenticates may switch it.

| Method | Path | Auth | Body / Notes |
|--------|------|------|--------------|
| GET | `/api/logging` | ● | The state (below) |
| PUT | `/api/logging/machines/:machineId` | ● | `{ on }` → the new state. `machineId` is `local`, the hub's own computer, or the id of a remote host; any other, a local host's id included, 404 `NOT_FOUND` |
| PUT | `/api/logging` | ● | `{ on }` → the new state, for every machine |

The body is exactly `{ "on": true }` or `{ "on": false }`; anything else, an empty body included, is
400 `VALIDATION_ERROR` and changes nothing. A state that cannot be stored, or a `config.toml` that
cannot be read or written when turning everything off would change it, is 500 `LOGGING_NOT_CHANGED`:
the state in force is as it was, and asking again completes it. The message names the file and, for
invalid TOML, the line, never its content.

```typescript
{
  by_hand: "debug" | "trace" | null,   // config.toml's level when the hub started, if it asks for detail
  machines: {
    id: string,                        // "local" first, then the remote hosts by id
    on: boolean,
    state: "not_connected" | "older_agent" | "until" | "no_end" | "exception" | "ended" | null,
    date: string | null,               // ISO 8601: its end while on, when it ended for "ended"
    agent_connected: boolean,
    logs_dir: string | null            // this hub's own, as it really is on disk (SPEC.md § 7), or
                                       // the one the agent connected now gave
  }[]
}
```

`state` is the first that applies. On: `not_connected` (a remote host whose agent is not connected),
`older_agent` (its agent has not the capability), `until` a date, `no_end`. Off: `exception` (off
although `config.toml` asks for detail), `ended` by itself, or null. `logs_dir` is another machine's
text: show it as text.

#### Logs

| Method | Path | Auth | Body / Notes |
|--------|------|------|--------------|
| GET | `/api/logs/hub` | ● | `{ entries, total }` from `hub.jsonl`, in file order. Query: `level` (minimum), `from_t` and `to_t` (ISO 8601), `search` (in `msg`, any case), `limit`, `offset` (see Pagination) |
| GET | `/api/logs/channels/:channelId` | ● | `{ entries, total }` for one channel, with the same query; `from_t` and `to_t` are milliseconds since the channel opened. An id that is not 26 alphanumerics answers 400 `INVALID_CHANNEL_ID`. No hub writes a channel's log (SPEC.md § 7), so the list is always empty |
| GET | `/api/logs/machines/:machineId/content` | ● or ticket | The logs of a machine as one ZIP (below). `machineId` is `local`, the hub's own computer, or the id of a remote host. No `HEAD` |
| POST | `/api/logs/machines/:machineId/ticket` | ● | → `{ ticket, expires_in: 60, name }`: what lets a browser's ordinary download reach the route above, and the name the archive has now. Refused as the download would be |

#### The logs of a machine (#1339)

One `.zip` for any authenticated client, whether detailed logging is on or not. Nothing of it is
written on the hub, and nothing is changed on the machine.

**What is in it.** For `local`, every log file of the hub's computer: the agent's, `hub.jsonl.old`,
`hub.jsonl` and the hub's detailed files. For a remote host, the agent's files as the program
installed on that host gives them (below), then the hub's detailed files, each reduced to the lines
whose `hostId` is that host, and left out when it has none. STORAGE.md § 12 lists the files. Each is
read from its first byte to its last line end within the size it had when it was opened: logging goes
on meanwhile, and what is logged later is in the next archive. A file with no whole line is left out.
Only regular files are read, never through a link.

**The answer.** 200, `Content-Type: application/zip`, `Content-Disposition: attachment` with the name
`lasterm-logs-<label>-<YYYY-MM-DD>.zip` (`this-computer` for `local`; the hub's date; what a file name
cannot hold replaced by `_`), `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, and no
`Content-Length`: it is chunked. **A download that could not give everything never ends normally**:
the connection closes before the last chunk, and the archive lacks the record that ends a ZIP, which is
all that an HTTP/1.0 client, to which nothing is chunked, can tell it by. So does one past what
a ZIP without ZIP64 holds: 4 GiB, or 65,535 files.

**Tickets** are those of a file in "Downloads" above, with this difference: one is for one machine's
logs, and a token's log tickets are counted apart from its file tickets, 32 of each.

**Errors**, before the first byte, answer `{ error: { code, message } }`:

| Status | Code | Meaning |
|--------|------|---------|
| 404 | `HOST_NOT_FOUND` | Not `local`, nor a remote host of this hub |
| 409 | `HOST_NOT_CONNECTED` | The host is not connected, or its connection was lost before it gave a file |
| 409 | `AGENT_TOO_OLD` | The program installed on the host does not know `--export-logs` |
| 404 | `NO_LOGS` | No file has a whole line to give |
| 502 | `LOGS_UNREADABLE` | A folder or a file could not be read, or the program did not run, did not answer in time, or gave something else |

**Over SSH.** Each download, and each ticket while it is made, runs the installed program once on the
host's own connection, in a session channel of its own. The program has 30 s to answer, on top of the
time the account's shell takes to start, then may stay silent 60 s while the hub waits for it. A
client that reads slowly holds the program back; one that leaves ends it. An open download counts as
one of "Downloads" above does: a gesture that would close the host's connection is refused, naming
"1 download", until it is told to stop it.

#### The export of an agent's logs (#1339)

`lasterm-agent --export-logs [--logs-dir=<folder>] [--channel release|dev]` writes this agent's log
files on its standard output. It connects to nothing, and creates, changes and logs nothing. The hub
passes the folder the agent it is connected to named in its HELLO, if it named one.

**The format is a contract between versions**: several hubs may use the program installed on a host. A
form this one could not be read as needs another option. After whatever the account's shell printed
(the hub looks within the first 64 KiB), the output is:

```
\0lasterm-export-logs 1\n         the start mark; \0 is one NUL byte
file <name>\n                     a file, given only when it holds a whole line
data <n>\n<n bytes>               its next bytes, n from 1 to 65536; as many times as needed
…                                 the other files: agent-daemon.*, then agent-detail.*, by name
end\n                             everything was given
```

- A line is ASCII. A name is exactly `agent-daemon.YYYY-MM-DD.jsonl` or
  `agent-detail.<UTC time>.<pid>.<number>.jsonl`, and comes once; the hub refuses any other.
- The bytes of a file end with a line end; the hub takes no other.
- `failed\n` in the place of a record says that a file or the folder could not be read; the program
  then says why on its standard error and exits 1. An output with neither `end` nor `failed` was cut.
- A folder that does not exist gives the start mark and `end`.
- A program that does not know the option prints nothing on its standard output, and
  `error: unexpected argument '--export-logs' found` on its standard error: `AGENT_TOO_OLD`.

#### Static Assets (served by @fastify/static)

| Prefix | Source | Notes |
|--------|--------|-------|
| `/public/fonts/` | `~/.config/lasterm/fonts/` | User custom fonts |
| `/public/system-fonts/<id>.ttf\|.otf` | OS font directories | A font the last `/api/fonts/system` scan found, by an opaque id (never a path) |
| `/public/sounds/` | `~/.config/lasterm/sounds/` | User custom bell sounds |
| `/public/wallpapers/` | `~/.config/lasterm/wallpapers/` | User wallpapers |
| `/` (fallback) | `static/` dir or SEA blob | Web UI bundle (unauthenticated) |

The four `/public/` prefixes above open to a valid `asset_token` query parameter, or, on a hub with a
bearer, to `Authorization: Bearer <token>` checked exactly as on `/api/*` (401 when it does not
validate); anything else answers 403 `ASSET_TOKEN_REQUIRED`. A browser page signs the URL with the
asset token; the desktop relays the request with its bearer and hands the DOM a blob URL, so it never
holds the asset token (#194). Their `Cross-Origin-Resource-Policy` is `same-origin`.

### Request/Response Body Schemas

**CreateHost:**
```typescript
{
  type: 'local' | 'ssh',             // required
  label: string,                      // required, 1-64 chars, alphanumeric + dot/dash/underscore, unique
  ssh_host?: string,                  // required if type=ssh, "hostname" or "ip"
  ssh_port?: number | null,           // range 1-65535; none or null is 22
  ssh_user?: string | null,           // SSH username
  ssh_auth?: 'agent' | 'key' | 'password',  // left out on an SSH host: 'key' with a key path, else 'agent'
  ssh_key_path?: string | null,       // required if ssh_auth=key
  ssh_config_host?: string,           // Host alias from ~/.ssh/config
  ssh_proxy_host_id?: string | null,  // jump host this hub knows (SPEC.md § 4.5b)
  ssh_proxy_spec?: string | null,     // or a jump as user@host:port; never both
  ssh_proxy_user?: string | null,     // with ssh_proxy_host_id: the user the jump is reached as, over its host's (#1047); null follows the host
  ssh_proxy_port?: number | null,     // with ssh_proxy_host_id: the port it is reached on, over its host's (#1047); 1-65535; null follows the host
  ssh_remote_daemon?: boolean | null, // keep an agent running there (#79); null follows [ssh] remote_daemon
  connect_timeout_seconds?: number | null, // 20-120 whole seconds per connection wait (#1034); null: the default
  icon_type?: 'auto' | 'emoji' | 'image',   // default 'auto'
  icon_value?: string | null,         // emoji char, or for 'image' a data:image/png|jpeg|gif|webp;base64 URI of at most 65536 chars
  color?: string | null,              // hex "#rrggbb" or null for auto
  default_cwd?: string,
  trust_remote_hints?: 'apply' | 'ask' | 'ignore',  // default 'apply'
  host_group_id?: string | null,      // host group ID
  profile_json?: string | null,       // host-level terminal profile (Layer 3), as JSON text
  elevation_method?: 'sudo' | 'doas' | 'pkexec' | 'gsudo' | 'custom' | null,
  custom_command?: string,            // the elevation command, when elevation_method is "custom"
  os?: 'linux' | 'darwin' | 'windows' | null,
  arch?: 'x64' | 'arm64' | null
}
```

**UpdateHost:** Same fields as CreateHost, all optional (partial update, deep merge). A field
left out keeps its stored value; `null` clears one that may be empty, such as `ssh_port` (back
to 22), `ssh_user`, `ssh_key_path` or `color` (#792).

Three writes give a sign-in method to an SSH host sent without `ssh_auth` (#917): CreateHost, an
UpdateHost that turns a local host with no stored method into an SSH one, and the import;
migration 027 gave one to the SSH hosts stored without it before. CreateHost stores `key` when
`ssh_key_path` is not blank, and `agent` otherwise; a key path made only of ASCII whitespace is
blank. That UpdateHost does the same, on the key path sent, or the stored one when `ssh_key_path`
is left out. Any other edit changes the stored method only when `ssh_auth` is sent:
`{ ssh_key_path }` alone on a host on `agent` leaves it on `agent`, and an edit without `ssh_auth`
leaves an SSH host stored without a method, as an internal writer can leave one, with none.
`ssh_auth: null` is refused on a host that is SSH once saved. A duplicate copies the method as
stored, none included. Connecting to an SSH host without a method, or through it, is refused.

Both routes answer 400 `VALIDATION_ERROR` for a field of another type than the one above, or a
value outside its choices (#795). An edit gets CreateHost's rules: each field it sends is checked
as a new host's would be, and an edit of `type`, `ssh_host`, `ssh_auth` or `ssh_key_path` is checked
on the host as it will be once saved, the stored values under the sent ones. An SSH host keeps an
address, and key auth a key path, sent or stored: `{ ssh_auth: "key" }` with none, or
`{ ssh_key_path: null }` on a host that stays on key auth, is refused; `{ ssh_auth: "agent",
ssh_key_path: null }` is not.

A `host_group_id` or `ssh_proxy_host_id` that names no host group or no host is 400
`VALIDATION_ERROR`, and nothing is written (#798).

`profile_json` is the host's Layer 3 profile as JSON text, checked as `PATCH
/api/hosts/:id/profile` checks a profile, on each member the edit introduces or changes (#848):
- text that is not a JSON object: 400 `VALIDATION_ERROR`;
- a key that is not a profile key: 400 `VALIDATION_ERROR` `Unknown profile key: <key>`, a
  `null` one included. `visualProfile`, the dialog's banner, border and tint, is a key of these
  routes only: an object, and a colour given in it as text is `#rrggbb` or empty, else 400
  `VALIDATION_ERROR`. Its other values, and their types, are not checked;
- a number that is not finite (`1e400`), or a value nesting objects and arrays more than 32 deep:
  400 `INVALID_VALUE`, naming the key;
- a value outside its rule (the file-transfer keys, § Configuration): 400 `INVALID_VALUE`.

Names are checked first, then the shape, then the values. A member sent as `null` is removed, as
`PATCH` removes it. A member the stored profile already holds with the same value is kept as it
is, unchecked, a `null` one included, so a profile an earlier version stored can still be edited;
except one holding a number that is not finite or nesting more than 32 deep, which is checked as
a new member is, and refused. What is stored is the object checked, serialized again, not the
text sent.

A field these routes do not know is ignored, `default_shell` among them: a host's default is a
launch profile (§ 4.4), which the hosts' profile routes set (#802).

**Host:** what `GET /api/hosts` and the routes above answer: the CreateHost fields as stored,
`id`, `sort_order`, `created_at` and `updated_at`, and what the hub records of the host on its
own, which no route writes:

```typescript
{
  discovered_shells?: string[],      // the shells its agent reported at the last connection (§ 3.1)
  discovered_shells_at?: string,     // when, ISO 8601
  discovered_default_shell?: string, // the one its agent starts when told none (#794): SHELL, or on
                                     // Windows a PowerShell, else COMSPEC (§ 3.1, #804)
  ssh_fingerprint: string | null,    // the host key pinned, null until one is
  ssh_proxy_fingerprint?: string,    // the key pinned for a jump given as a spec
  agent_sha256?: string              // the agent binary pinned
}
```

`discovered_default_shell` is the shell whose launch profile the hub marks as the host's default
while the user has chosen none: Edit Host shows it beside "Automatic" (#802).

**CreateGroup:** (tab channel groups; no other key)
```typescript
{
  host_id: string,              // required, the host the group is for
  name: string                  // required, 1-128 chars, not only whitespace
}
```

**UpdateGroup:** (no other key)
```typescript
{
  name: string                  // required, 1-128 chars, not only whitespace
}
```

**CreateHostGroup:**
```typescript
{
  name: string,                 // required, 1-32 chars once trimmed: letters, digits, space, - and _; unique
  color?: string | null         // hex "#rrggbb"
}
```

**UpdateHostGroup:**
```typescript
{
  name?: string,                // as for CreateHostGroup
  color?: string | null         // null clears it
}
```

A host group answers `{ id, name, sort_order, color, created_at, updated_at }`.

**CreateLaunchProfile:**
```typescript
{
  name: string,                 // required, 1-100 chars, unique (case-insensitive)
  shell: string,                // required, an executable path, not a command
  args?: string[] | null,       // at most 64, each at most 1024 chars
  cwd?: string | null,          // working directory, at most 1024 chars
  env?: Record<string, string> | null, // at most 100 (values masked in responses)
  mode?: 'shell' | 'process',   // default 'shell'
  elevated?: boolean,           // default false
  supported_os?: 'linux' | 'darwin' | 'windows' | 'any', // default 'any'
  icon_type?: 'auto' | 'emoji' | 'image', // default 'auto'
  icon_value?: string | null,   // at most 256 chars
  color?: string | null,        // hex "#rrggbb"
  profile_overrides?: Partial<TerminalProfile> | null, // camelCase keys; see below
  sort_order?: number | null,   // a safe integer; default 0
  report_directory?: boolean    // default false: its PowerShell reports its directory (§ 3.2, #839)
}
```

A body that is not an object is refused with 400 `VALIDATION_ERROR` `body must be an object`.
`profile_overrides` is checked as a terminal's profile write (#916): it must be an object (400
`VALIDATION_ERROR` otherwise); a key that is not a profile key, or one set only globally or for a
host (`transferFallbackDir`, `transferVerify`), 400 `VALIDATION_ERROR`; a number that is not
finite, a value nested more than 32 deep, or a file-transfer value outside its table 400
`INVALID_VALUE` naming its key. A `null` member is checked only against the list of profile
keys: under a key set only globally or for a host it is accepted. Keys are camelCase
on write; a response gives them in snake_case, so a client sending a response's overrides back
converts them first. `sort_order` that is not a safe integer: 400 `VALIDATION_ERROR`
`sort_order must be an integer`. Every refusal stores nothing, and comes before the 409 for a
taken name.

**UpdateLaunchProfile:** Same fields as CreateLaunchProfile, all optional. A field left out keeps
its stored value. `null` clears a field that may be empty (`args`, `cwd`, `env`, `icon_value`,
`color`, `profile_overrides`), and is refused on the others (#665). In `env`, the mask
`"********"` keeps the stored value of that variable.

A launch profile answers with every field it has, `report_directory` always among them, `true` or
`false`.

**AgentTarget:**
```typescript
{
  os: 'linux' | 'windows' | 'darwin',
  arch: 'x64' | 'arm64',
  triple: string | null,
  status: 'bundled' | 'error' | 'cached' | 'stale' | 'missing' | 'untrusted' | 'unsupported',
  version?: string,
  expected_version: string,
  size?: number,
  mtime?: string                  // ISO 8601
}
```

**Agent targets:**
```typescript
// GET /api/agents/targets
{
  hub_version: string,
  targets: AgentTarget[]
}
```

Errors: `AGENT_STATUS_ERROR` (500).

**Agent fetch:**
```typescript
// POST /api/agents/fetch
{ os: 'linux' | 'windows' | 'darwin', arch: 'x64' | 'arm64', version?: string }

// 202 Accepted
{
  job_id: string,
  snapshot: {
    os: 'linux' | 'windows' | 'darwin',
    arch: 'x64' | 'arm64',
    downloaded: number,
    total?: number,
    phase: 'download' | 'verify'
  }
}

// 200 OK
{ status: 'already_cached' }
```

Errors: `UNSUPPORTED_TARGET`, `BUNDLED_TARGET`, `BAD_VERSION`.

**Agent prune:**
```typescript
// POST /api/agents/prune
{ version?: string }

// 200 OK
{ removed: number }
```

Errors: `BAD_VERSION`.

**Agent import:**
```typescript
// POST /api/agents/import
// multipart/form-data; all fields must precede files
fields: {
  os: 'linux' | 'windows' | 'darwin',
  arch: 'x64' | 'arm64',
  version: string,
  attested: 'true',
  force?: 'true'
}
files: {
  binary: File,
  manifest: File
}

// 200 OK
{
  path: string,
  version: string,
  verified: true
}
```

Errors: `CHECKSUM_MISMATCH`/`CHECKSUM_MISSING` (422), `INSECURE_CACHE_DIR`/`ALREADY_CURRENT` (409), `UNSUPPORTED_TARGET`/`BUNDLED_TARGET`/`BAD_VERSION`/`ATTESTATION_REQUIRED`/`BAD_MULTIPART` (400), `TOO_LARGE` (413), `DISK` (500).

**Agent manager error responses:**
```typescript
{
  error: {
    code: string,
    message: string
  }
}
```

All agent-manager routes require `Authorization: Bearer <token>` (`AUTH_REQUIRED`, `AUTH_INVALID`, or `AUTH_UNAVAILABLE` with a 503 while the token store cannot be read, for any token but the primary, which is accepted then as on every REST route). Mutation routes also enforce the Origin guard (`ORIGIN_FORBIDDEN`).

**Error responses:**
```typescript
// Most non-2xx responses return, as the agent manager's do:
{
  error: {
    code: string,               // machine-readable (e.g., "NOT_FOUND", "VALIDATION_ERROR")
    message: string             // human-readable description
  }
}

// The bearer check (401, 503) and the routes that end the hub return the older flat shape:
{
  error: string,                // "AUTH_REQUIRED", "AUTH_INVALID", "AUTH_UNAVAILABLE", ...
  message: string
}
```

A body that a route's JSON schema refuses (`POST /api/groups`, `PATCH /api/channels/:id`, ...)
gets Fastify's own 400: `{ statusCode, code: "FST_ERR_VALIDATION", error: "Bad Request", message }`.

### Agent Error Codes

Complete list of codes returned in SPAWN_ERR and ERROR messages:

| Code | Origin | Meaning |
|------|--------|---------|
| `SHELL_NOT_FOUND` | Agent | Shell binary not found at path |
| `PERMISSION_DENIED` | Agent | Cannot spawn PTY (user/cgroup restriction) |
| `PTY_SPAWN_FAILED` | Agent | The PTY could not be spawned, for any other reason |
| `CHANNEL_EXISTS` | Agent | SPAWN named a `channel_id` the agent already holds |
| `ELEVATION_PASSWORD_REQUIRED` | Agent | An elevated SPAWN needs a password; the hub asks for one (AUTH_PROMPT) and sends the SPAWN again |
| `ELEVATION_CUSTOM_CMD_MISSING` | Agent | An elevated SPAWN with `elevation_method: "custom"` and no `custom_command` |
| `ELEVATION_FAILED` | Agent | The elevation command could not be prepared |
| `CHANNEL_NOT_FOUND` | Agent | ATTACH/INPUT/RESIZE for unknown channel_id (DESTROY and SNAPSHOT_REQ answer nothing); also for a channel another hub owns, which is never told apart from an unknown one, byte for byte. Only the ATTACH's carries its `request_id` (§ 3.3) |
| `INVALID_MESSAGE` | Agent | A frame it cannot decode, an unknown type included, or STOP to a stdio agent (§ 3.17, § 7) |
| `DISPLACED` | Agent | A newer connection of the same hub took this one's place, and this one ends (§ 3.1b) |
| `OTHER_HUBS_HOLD_CHANNELS` | Agent | STOP without `force`, refused while other hubs hold channels; `other_owner_channels` carries how many, and the message says it too (§ 3.17) |
| `AUTH_REQUIRED` | Agent | A daemon connection did not open with an AUTH carrying `hub_key` within 5 s; the connection is closed (§ 3.1b) |
| `AUTH_INVALID` | Agent | The AUTH that opened a daemon connection carried a token the daemon refuses, or an empty `hub_key`; the connection is closed (§ 3.1b) |
| `INPUT_DROPPED` | Agent | An INPUT was dropped: its terminal takes no input and the channel's input queue (1 MiB) is full. Every INPUT to that channel is dropped until the terminal has taken what is queued; said once per gap, with `channel_id` (§ 3.4). The hub relays it to that channel's clients as `INPUT_DROPPED` (§ 4.12) |

### Pairing Code Format

- 8 numeric digits (`0-9`), leading zeros allowed (e.g., `00729316`)
- Generated via `crypto.randomInt(0, 100_000_000).toString().padStart(8, '0')`
- Expires: ISO 8601 timestamp, 60 seconds from creation
- Stored only as a keyed hash, under a key the hub holds for one run: a code issued before the
  hub's last start is unknown to it (SECURITY.md § 2.3)

## 7. Version Negotiation

HELLO includes `version: 1`. The hub accepts only its own protocol version
(`AgentConnection.handleData`, strict equality with `PROTOCOL_VERSION`):

| Agent | Hub | Result |
|:-----:|:---:|--------|
| 1 | 1 | Compatible |
| any other | 1 | Hub closes the connection, sending nothing; the agent is not used |

There is no downgrade. The agent's own version is a separate check: a deployed agent whose
`agent_version` is not the hub's is refused with `AGENT_VERSION_MISMATCH` (§ 4.14), and a remote
daemon left by an older hub is reported `outdated_agent` (§ 4.7).

An agent skips a frame it cannot decode, an unknown type included, and answers
`ERROR { code: "INVALID_MESSAGE" }`. The hub ignores a message type it does not know, from an
agent or a client. A client ignores a message type it does not know, from the hub: its socket
hands each message to the listeners of its type alone, and has none for a type added after it, so
a hub can add one, as `HOSTS_CHANGED` (§ 4.18) was after 0.15.0. A client newer than its hub never
receives that type, and reads the lists as before: at startup, after its own writes, and on a
reconnect.
