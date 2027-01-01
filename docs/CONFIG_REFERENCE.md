# lasterm — config.toml Reference

## Location

| Platform | Path |
|----------|------|
| Linux / macOS | `$XDG_CONFIG_HOME/lasterm/config.toml` (default: `~/.config/lasterm/config.toml`) |
| Windows | `%APPDATA%\lasterm\config.toml` |

A development build, any build but the release workflow's, reads that file too, as the release
build sees it (on Windows, the Store package's own copy when it has one), and applies its own
`lasterm-dev/config.toml` on top: a key there replaces the same key of the same section, and
`[appearance.<key>]` tables merge key by key too; any other value, such as `[terminal] env`,
replaces the release file's whole. It never writes the release file: Settings and
`lasterm config edit` change its own file only. It ignores the release file's `[agent]
socket_path`, which names the release build's agent, but uses one set in its own file. A file
that does not parse is ignored, with one warning (SPEC.md § 7, Build channels).

## State directory and hub port

The hub stores databases, logs, TLS material and `runtime.json` in
`~/.local/state/lasterm/` on Linux and `%LOCALAPPDATA%\lasterm\` on Windows.
`runtime.json` records the hub's HTTPS endpoint and the TLS public key fingerprint.

The hub uses `--port` when passed, then `LASTERM_PORT` when set. Otherwise,
Windows or Linux assigns a free port.

## Config Cascade

Settings are resolved through four layers. Each layer deep-merges on top of the previous; the last layer wins.

| Priority | Source | Scope |
|----------|--------|-------|
| 1 | Built-in defaults (code) | Global |
| 2 | `config.toml` (this file) | Global |
| 3 | Per-host profile (`hosts.profile_json` in meta.db, set via API) | Per host |
| 3.5 | Agent visual hints (from HELLO message, ephemeral). No agent sends any today, so this layer is empty (SPEC.md § 4.4) | Per session |
| 4 | Per-channel profile (`channels.profile_json` in meta.db, set via API) | Per channel |

Merge rules: objects merge recursively, scalars overwrite, `null` removes a key (falls back to previous layer), arrays replace entirely. `[terminal] env` is the exception: a `null` there is a removal that reaches the terminal (see below).

Layers 3–4 (host and channel profiles) only accept `[terminal]` keys (font, theme, cursor, wallpaper, etc.), and layer 4 not `transfer_fallback_dir` nor `transfer_verify`, which are the host's. UI sections (`[tabs]`, `[search]`, `[appearance]`, etc.) are global-only and are ignored in per-host/per-channel profiles.

---

## Sections

### [terminal] — Terminal Profile Defaults

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| font_family | string | `"Consolas", "Liberation Mono", "Courier New", monospace` | Font family stack |
| font_size | number (8–72) | `14` | Font size in pixels |
| theme | string | `"catppuccin-mocha"` | Color theme name |
| theme_overrides | table | `{}` | Per-color overrides (e.g. `{ foreground = "#ffffff" }`) |
| cursor_style | `"block"` \| `"underline"` \| `"bar"` | `"block"` | Cursor shape |
| scrollback | number | `5000` | Scrollback buffer lines |
| bell_sound | `"mute"` \| `"system"` \| `"custom"` | `"mute"` | Sound when the terminal receives BEL: none, a generated tone, or `bell_custom_file` |
| bell_custom_file | string | — | With `bell_sound = "custom"`: a file name in the config dir's `sounds/` (.wav, .mp3, .ogg) |
| bell_badge | boolean | `true` | Mark the terminal's tab when it receives BEL |
| record_terminals | boolean | `false` | Record each terminal from its start (a new terminal, a restart), until it ends or Stop saves it as a `.cast` file (#80). Only a boolean counts. Set for every host here, or for one host or one terminal in Settings › Terminal. A recording holds everything the terminal printed, secrets included; it stays on this computer until discarded, or saved through the save dialog (a download without that dialog keeps it until Discard) |
| scrollbar_markers | boolean | `true` | Mark a search's matches in the terminal's scrollbar. With `[appearance.scrollbar] style = "hidden"`, the gutter kept for them goes too. Settings › Search › Scrollbar Markers, for every host, one host or one terminal |
| wallpaper | string | `""` | Wallpaper filename (jpg/jpeg/png/webp/gif/avif, max 10 MB) |
| wallpaper_blur | number (0–20) | `0` | Wallpaper blur in pixels |
| wallpaper_dim | number (0–100) | `0` | Wallpaper dim percentage |
| background_mode | `"image"` \| `"solid"` \| `"transparent"` | `"image"` | `image`: the wallpaper, solid when there is none; `solid`: the theme's opaque background; `transparent`: see-through in the desktop app, solid in a browser (SPEC.md § 6) |
| window_effect | `"none"` \| `"mica"` \| `"acrylic"` \| `"vibrancy-*"` | `"none"` | Desktop only, with `background_mode = "transparent"`: the native material behind the window. Windows 11 offers `none`, `mica` and `acrylic`, macOS the vibrancy variants; any other value is `none`. Moving between see-through and a material takes effect at the next launch (SPEC.md § 6) |
| env_mode | `"inherit"` \| `"minimal"` | `"inherit"` | What a terminal's environment starts from, applied by the agent on the terminal's host: `inherit`, the environment that agent runs with; `minimal`, only what programs need to run (`HOME`, `USER`, `PATH`, `LANG`, `LC_*`… on Unix; `SystemRoot`, `Path`, `USERPROFILE`, `TEMP`… on Windows — the full lists are in PROTOCOL.md § 3.2), taken from it, never invented. Either way the inherited `NO_COLOR` is dropped and the terminal says what it is: `TERM=xterm-256color` (Unix), `COLORTERM=truecolor`, `TERM_PROGRAM=lasterm`, `TERM_PROGRAM_VERSION`. `env` can remove or change any of them |
| env | table of name → string or `false` | `{}` | Changes to that start, for every terminal: a string sets the variable, `false` removes it (TOML has no null; host and terminal profiles write `null`). A host's `env` changes what this one sets, a terminal's both, and the same name set closer wins, either way. Only the changes are stored, never the environment they produce: a variable that appears on the host later still reaches new terminals unless it is removed. A launch profile's own `env`, then the spawn request's, are applied over these. Names compare without case on Windows hosts. Stored in the clear: no place for secrets. Reaches new and restarted terminals, never running ones. Example: `env = { EDITOR = "hx", PAGER = false }` |
| when_ended | `"ask"` \| `"restart"` \| `"close"` | `"ask"` | What a pane does when the terminal in it ends. `ask` shows Restart and Close over it. `restart` brings it back, except one that ended within 5 seconds of starting, one that runs a command, and one whose write lock another window holds: those show the overlay, saying why. `close` closes its pane, deleting the terminal unless `[panes] keep_ended` keeps it. Neither applies, as it happens, to a terminal stopped from elsewhere — killed, its session closed, its agent replaced, or Lasterm quit — which keeps the overlay, saying so. A terminal found already ended, at launch or on a reload or an attach, shows the overlay first, then follows the setting once, when its pane is on screen (its tab is shown, or it is a split beside the one shown) in the window that has the focus: never in the background, and never in two windows at once. That includes one that ended with its agent replaced or with Lasterm quitting. It keeps asking when it was killed, it or its session, when it runs a command, and when a restart from that pane ended before the pane could reach it; one restarted this way that ends again within 5 seconds is held back as above. Set for every host here, or for one host or one terminal in Settings › Terminal. "Always do this" on the overlay, for this host or everywhere, writes it too, and drop the overrides nearer to that terminal so that it holds there. The overlays already waiting in that window, on that host or everywhere, then do the same once each is on screen, when their own setting now says so; one that ended within 5 seconds of starting, runs a command, or whose write lock another window holds keeps asking. A restart, this setting's or Restart clicked, that finds the terminal's host away (the hub is reconnecting it, or lost it while the terminal started) shows "Waiting for" and the host's name, "Waiting for raspberrypi…", with Cancel, in place of the overlay, and restarts it once, on its own, when that host is connected again, whatever the view and the focus; Cancel brings the overlay back. A restart that fails for any other reason shows the overlay with that reason |
| transfer_drop | `"upload"` \| `"off"` | `"upload"` | What dropping files on a terminal does: send them to its host, or nothing. Global, per host or per terminal. |
| paste_warning | `"auto"` \| `"always"` \| `"never"` | `"auto"` | When a paste of two or more lines first shows a card over the pane, with how many lines, the first three, Paste and Cancel; nothing is sent before Paste. `auto` asks only while the program has bracketed paste off, so that each line would run as soon as it arrives: cmd, and PowerShell with PSReadLine as measured, leave it off; a recent bash or zsh turns it on at its prompt. One line ending in a line break does not ask. "Don't ask again" on the card sets `never` for that host or everywhere. Global, per host or per terminal |
| transfer_confirm_drop | boolean | `true` | Ask before the upload a drop starts, showing where the files go. Global, per host or per terminal |
| transfer_on_conflict | `"ask"` \| `"replace"` \| `"keep_both"` \| `"skip"` | `"ask"` | What an upload does with a file of the same name where it lands: ask, replace it, keep both under a new name, or skip it. Global, per host or per terminal |
| transfer_follow_cwd | boolean | `true` | Upload into the folder the terminal's shell is in, when it is known; otherwise into `transfer_fallback_dir`. Global, per host or per terminal |
| transfer_fallback_dir | string, up to 1024 characters | `""` | Where an upload lands, and where the files panel opens, when the shell's folder is unknown or not followed; `""` is the home folder, and so is a folder that cannot be opened (the panel says why). `${VAR}` is expanded on the host as the agent expands a launch profile's `cwd`: from the terminal's own variables, then from the account's environment there; `\${VAR}` stays as written, so on Windows put the variable first (`${USERPROFILE}\Downloads`). Global or per host only: a terminal's profile refuses it |
| transfer_verify | boolean | `true` | Check each upload by SHA-256 on a host whose SSH server offers no SFTP, where the bytes go through the account's shell; it costs one hash of a file just written, on that host only. Global or per host only: a terminal's profile refuses it |

The file-transfer keys are checked where they are written: `PUT /api/config/global` and a host's or a terminal's profile answer 400 for a value outside the table, and one written by hand in this file that they would refuse is not read, leaving the default. Settings › File transfer sets them.

---

### [tabs] — Tab Bar

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| close_button | boolean | `true` | Show close button on tabs |
| new_tab_position | `"end"` \| `"afterActive"` | `"end"` | Where new tabs appear |
| confirm_close_all | boolean | `true` | Confirm before closing all tabs |
| confirm_close_others | boolean | `true` | Confirm before closing other tabs |
| scope | `"global"` \| `"perHost"` | `"global"` | Which tabs the bar shows: every tab whatever host is in view, or only the tabs whose terminals are on the host in view. Neither closes anything |
| host_marker | `"dot"` \| `"initials"` \| `"edge"` \| `"none"` | `"dot"` | How a tab says which host its terminal is on: a coloured dot, the host's initials, a coloured top edge, or nothing |

---

### [panes] — Panes

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| max_panes | number | `4` | Panes a tab may hold, empty ones included; a split past it is refused with a notice |
| keep_ended | boolean | `false` | Closing a terminal that has ended — its pane, or a tab holding it — leaves it greyed out in the sidebar, to restart later with the same settings, instead of deleting it. Its output is not kept |

---

### [channels] — Channel / PTY Defaults

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| default_group_name | string | — | Name for ungrouped channels. Unset or empty, it is "General" in the display language |
| auto_group | `"none"` \| `"first"` | `"none"` | Auto-assign new channels to the first group |

---

### [startup] — Startup Behavior

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| auto_open_welcome | boolean | `true` | Auto-open welcome tab on host connect |

---

### [title] — Terminal and Window Title

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| source | `"dynamic"` \| `"static"` \| `"process"` | `"dynamic"` | The title a program sets (OSC 0/2), a fixed one, or the foreground process's name |
| static_title | string | — | The title shown when `source = "static"` |
| max_length | number | `50` | Max title display characters (a fractional value is rounded down) |
| truncation | `"start"` \| `"middle"` \| `"end"` | `"end"` | Ellipsis placement when title is truncated |
| prefix | string | — | Global prefix prepended to all tab titles |
| window_title | boolean | `true` | Update browser / window title |
| window_format | string | `"lasterm - {prefix}{host} - {title}"` | Window title format string |

---

### [search] — Find in Terminal

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| position | `"top-right"` \| `"bottom-right"` \| `"bottom-bar"` | `"top-right"` | Search box position |
| highlight_on_close | `"clear"` \| `"fade"` \| `"persist"` | `"clear"` | Search highlight behavior when closing the box |
| history_size | number | `20` | Number of recent searches to remember |

Whether matches are marked in the scrollbar is `[terminal] scrollbar_markers`, which a host or a terminal can override.

---

### [layout] — UI Panel Dimensions

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| host_rail_columns | integer (1–5) | `1` | Host rail columns. More than one makes the rail a grid, filled left to right, then down |
| host_rail_badge_size | `"small"` \| `"medium"` \| `"large"` | `"medium"` | Host rail badge size: 28, 36 or 44 px. Set in *Settings › Appearance › Host rail*, global only |
| sidebar_width | number | `200` | Terminal list width in pixels. `0` starts it folded, in a browser where it was neither folded nor pinned yet; pinned, it is then 200 px wide. Whether the list is folded, or hidden with the host rail, is kept by each browser, not here |
| transfer_panel_width | integer (240–4096) | `300` | The files panel's width in pixels, as its edge was last dragged; shown no wider than half of the area the panes and the panel share, and kept as saved; anything else leaves the default |
| files_columns | string | `"size,modified,mode,owner"` | The columns the files panel lists after Name, comma-separated, in that order; `""` shows Name only. A narrow panel still drops some. A name it does not know, a repeat or another order leaves the default |
| files_size_width | integer (40–400) | `52` | The files panel's Size column, in pixels, as its header edge was last dragged; anything else leaves the default |
| files_modified_width | integer (40–400) | `64` | The Modified column's width, as `files_size_width` |
| files_mode_width | integer (40–400) | `70` | The Mode column's width, as `files_size_width` |
| files_owner_width | integer (40–400) | `80` | The Owner column's width, as `files_size_width` |

The rail's width follows from its columns and its badge size: `12 + n·badge + (n−1)·6` px, never under 48 px, so one Medium column is 48 px. Dragging the rail's edge snaps to whole columns, and a new badge size keeps the columns.

---

### [transfer] — The Files Panel

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| panel_side | `"right"` \| `"left"` | `"right"` | Which side of the window the files panel opens on |
| open_on_drag | boolean | `true` | Dragging files over the window opens the panel |
| max_concurrent | integer (1–3) | `2` | Transfers run at once; the others wait their turn |
| show_hidden | boolean | `false` | The panel lists dot files |
| keep_unfinished_downloads_days | integer (0–365) | `7` | Days the desktop app keeps a paused or interrupted download after its last byte or order; `0` for no limit |

Global only: Settings › File transfer › Panel. A value `PUT /api/config/ui` would refuse is not read from this file either, and leaves the default. What a terminal does with dropped files is in `[terminal]` (`transfer_*`), which a host or a terminal can override.

---

### [keyboard] — Keys

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| key_hints | boolean | `true` | A line naming the keys that work where the keyboard is: at the bottom of Settings, and under the host rail and the terminal list while the keyboard is in the rail, the list or the tab bar. It shows for the keyboard only, never for a click. Set in *Settings › Appearance › Keyboard › Show key hints*, global only |

The shortcuts overlay opens with Ctrl+/ by default and lists the active chords.

### `[keybindings]`

In **Settings → Global → Keybindings**, record a new chord, disable it, or reset it to its default. Saved changes reach updated windows on the same hub immediately, including when a terminal is open. An older client picks up the changes after its normal update and reload. The operating system or browser may intercept some combinations before Lasterm receives them.

Where Ctrl+Shift+B is already given to another action and `panels.toggle` is absent, the other action keeps it and `panels.toggle` has no chord.

To edit `config.toml` directly, use quoted, case-sensitive action IDs. Dev inherits IDs omitted from its overlay from the shared Store config. An ID absent from the effective configuration uses its default. Set an action to `"none"` to release its chord to the focused control or terminal.

```toml
[keybindings]
"palette.open" = "ctrl+shift+y"
"pane.splitRight" = "alt+shift+="
"tab.next" = "none"
```

Use `ctrl` (Ctrl or Cmd) or `alt`, optionally with `shift`. Letters, comma and slash are matched by the character typed, and slash uses the Shift needed to type it. The digit row, arrows (`left`, `right`, `up`, `down`) and `=`, `-`, `\` use physical keys. Function keys use `f1` through `f12`, and the other supported names are `tab` and `space`. In a double-quoted TOML value, write the one backslash as `\\`. Fixed terminal, clipboard and navigation shortcuts remain reserved where they apply.

Manual edits take effect when the hub restarts or after the next successful shortcut save. Finish editing the file before saving from Settings. Reset removes the owned override in Store. In Dev, it removes the overlay entry when Store omits the ID or supplies the same default. When Store supplies a different chord, disables the shortcut, or contains an invalid value for that ID, Reset writes the default to the overlay. That entry also masks later Store changes until it is removed from the Dev file. The Store file stays untouched.

---

### [ui] — UI Behavior

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| on_channel_dead | `"close"` \| `"readonly"` | `"readonly"` | Action when a channel process exits |

---

### [appearance] — Theme and Visual

**Display language** is under **Settings › Global › Appearance**. **System** follows the Windows display languages in the desktop app and the browser's preferred languages in a browser tab. Selecting a language applies it in the current window without reloading. The desktop saves its choice in its local profile. A browser saves its choice for that browser profile and Lasterm address, and other open tabs pick it up when they reload. Output from terminals and names supplied by the hub or the user stay in their original form.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| theme | string | `"catppuccin-mocha"` | UI theme name |
| settings_placement | `"right"` \| `"centre"` | `"right"` | Where Settings opens: at the right, with the rest of the window in view, or in the middle of the window. In a window narrower than 640px it fills the window; in a wider one shorter than 480px it is on the right. Settings › Appearance › Settings open |

**New installations.** The first start of a release build creates this file with `theme = "lasterm-dark"`, and
`enabled = true`, `dark_theme = "lasterm-dark"` and `light_theme = "lasterm-light"` under `[appearance.auto_switch]`:
the neutral themes, dark or light as the system is. It does so only when `meta.db` (state directory), `config.toml` and
`themes/` (configuration directory) are all absent. An existing installation's file is neither created nor changed, and
the defaults of these tables apply to every key it leaves out. When the file cannot be created, for instance on a file
system without hard links, the hub prints a warning and starts on those defaults, and keeps them at the next starts.

#### [appearance.auto_switch] — Auto Theme Switching

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| enabled | boolean | `false` | Auto-switch theme based on system dark/light preference. Switching it off in Settings also saves the theme it had picked as `theme` |
| dark_theme | string | `"catppuccin-mocha"` | Theme to apply in dark mode |
| light_theme | string | `"one-half-light"` | Theme to apply in light mode |

#### [appearance.opacity] — Component Opacity

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| terminal | number (0–100) | `100` | Terminal pane opacity % |
| sidebar | number (0–100) | `100` | Channel sidebar opacity % |
| host_rail | number (0–100) | `100` | Host rail opacity % |
| tab_bar | number (0–100) | `100` | Tab bar opacity % |

#### [appearance.scrollbar] — Scrollbar Customization

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| style | `"thin"` \| `"wide"` \| `"hidden"` | `"thin"` | Scrollbar size preset |
| thumb_color | string | from theme | Custom thumb color (hex, e.g. `"#888888"`) |
| track_color | string | from theme | Custom track color (hex) |
| width_thin | number | `6` | Pixel width used for the `thin` style |
| width_wide | number | `14` | Pixel width used for the `wide` style |

---

### [gc] — Garbage Collection

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| dead_retention_hours | number | `24` | Hours to keep dead channel output before GC (0 = immediate) |
| max_size_per_channel_mb | number | `10` | Max storage per channel in MB, its last screen snapshot included; the oldest output goes first (STORAGE.md § 7) |

---

### [recording] — Terminal recordings

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| max_total_mb | number with an integral value ≥ 1 | `1024` | The most all recordings waiting to be saved may hold, in MB of exported `.cast`. Once reached, no recording starts and the open ones end with a marker; nothing is deleted. Read when the hub starts. Any other value gives the default, with a warning (STORAGE.md § 4.3) |

---

### [ssh] — Reaching hosts over SSH

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| trust_known_hosts | boolean | `false` | Trust a host key that `~/.ssh/known_hosts` already holds, without asking. Applies to first connections only, where the attempt found no pin: a key that changed under a pin is asked about in a Connect or a connection test and refused by a reconnect (unless it is the key that host last accepted for this run, SECURITY.md §3.3), and `@revoked` still refuses. See SECURITY.md §3.3. |
| remote_daemon | boolean | `false` | Leave an agent running on remote hosts, so their terminals outlive the SSH connection and a hub restart (#79). The Add Host dialog preselects Yes (No or this default are the other choices), the batch import stores one Yes/No checkbox, ticked by default, for every imported host, and Duplicate copies the source host's answer; older hosts and API-created hosts without the field follow this default. A Windows remote keeps one too, where its SSH server lets a process outlive the session (#755). See the note below on lingering. |

**`remote_daemon` and lingering.** On a Linux host with systemd, the daemon runs in a systemd scope of its own, outside your login sessions, but only when lingering is on for your user there. Without lingering it runs in the SSH session that started it. That session outlives the logout where `KillUserProcesses=no`, the default on Debian and its derivatives. Where it is `yes`, the logout ends the daemon and its terminals. To keep them, run this on the host: `loginctl enable-linger <user>` (SPEC.md § 3.2).

---

### [agent] — Agent Daemon

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| socket_path | string | auto-detect | UDS path (Linux), or named pipe `\\.\pipe\<name>` (Windows) for daemon IPC. On Windows a non-empty value that is not a pipe is refused (an empty one keeps the default): the hub fails to reach the local agent with an error naming the key, and `lasterm-agent --socket` exits (#733) |

The agent's log level and format come from `[logging]` (SPEC.md § 6.2); a `log_level` under `[agent]` is not read. Neither are `buffer_per_channel` and `buffer_global`: nothing applies them, and the output a daemon keeps for an away hub is bounded by constants (SPEC.md § 3.2). A file that still sets them loads as before.

---

### [logging] — Hub and Agent Logs

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| level | `"trace"` \| `"debug"` \| `"info"` \| `"warn"` \| `"error"` | `"info"` | Hub and agent log level. `debug` and `trace` turn detailed logging on for every machine at the hub's next start, in files of its own (SPEC.md § 6.2); turning it off everywhere writes `info` here if it still asks for detail. The security events of SECURITY.md § 7.1 are written whatever it says |
| format | `"jsonl"` \| `"text"` | `"jsonl"` | How lines are rendered on stderr. `logs/hub.jsonl` is always JSONL |
| output | `"stderr"` \| `"file"` \| `"both"` | `"file"` | Where the hub writes its log; `file` and `both` write `logs/hub.jsonl` in the state directory, INFO and above. Detailed logging always goes to its files |
| max_age_days | number | `30` | Age in days past which a hub started through `main.ts` deletes a channel log in `logs/channels/` as it starts; 0 keeps them. No hub writes channel logs (SPEC.md § 7), so it deletes nothing, and it never applies to `hub.jsonl` |
| max_size_mb | number | `50` | Read only by the channel logger, which nothing starts: it has no effect |
| agent_files_kept | number | `7` | Log files an agent daemon keeps, one per day it logs something; 0 keeps them all. A whole number up to 3650; anything else leaves the default. Passed to every daemon the hub starts, local or remote, when it starts: Settings › Logs sets it (STORAGE.md § 12.1) |

What each entry point writes is in SPEC.md § 6.2.

---

### [elevation] — Elevated Terminals

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| method_linux | `"sudo"` \| `"doas"` \| `"pkexec"` \| `"custom"` | `"sudo"` | How an elevated terminal starts on a Linux host |
| method_darwin | `"sudo"` \| `"doas"` \| `"custom"` | `"sudo"` | The same on macOS |
| method_windows | `"gsudo"` \| `"custom"` | `"gsudo"` | The same on Windows |
| custom_command_linux, custom_command_darwin, custom_command_windows | string | — | With `custom`: the absolute path of the command, without arguments: at most 4096 ASCII letters, digits, spaces and `/ \ . _ : -`, and no `..` segment. Any other string is ignored, with a line on stderr; an empty one counts as unset |

A host can choose its own method in its settings, which wins over these.

---

### [server] — Hub Endpoint

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| tls_certificate | string | — | Path of a PEM certificate for the hub to serve instead of the one it generates. Set with `tls_key`, both or neither: one without the other stops the hub. SPEC.md § 3.4 says when a browser can then install the web UI |
| tls_key | string | — | Path of that certificate's private key |
| cors_origins | array of strings | `["tauri://localhost", "http://tauri.localhost"]` | Origins allowed to call the hub from a page. Replaces the default list, so keep the desktop's two origins in it; `https://localhost:<port>` and `https://127.0.0.1:<port>` are added once the hub listens. A `*` matches the digits of a port, e.g. `"https://app.example:*"` |

---

### [access] — Remote Access

Reaching Lasterm from another device, through a private network such as Tailscale or a proxy that runs
on this computer (#96). Read SECURITY.md § 2.4 before turning it on: a paired device can do everything
you can do in a terminal here.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| enabled | boolean | `false` | `true` opens the second listener. With `false` the two others are not judged |
| address | string | — | What the devices open, e.g. `"https://desk.example.com"`: `https`, a name rather than an IP address, a port if it is not 443, and no path, user, query or fragment. Needed when `enabled` is true |
| port | number | `4300` | Where the hub listens, in plain HTTP on `127.0.0.1`, from 1 to 65535: what the private network or the proxy forwards to. The hub never takes another; one that is taken is tried again every minute |

Settings › Devices › Remote access writes this section and applies it at once. Edited by hand, the
file is read at the hub's start. A wrong value leaves the access closed, and the hub starts. A
development build reads this section from its own `config.toml` only. `GET /api/access` says the state
and why it is closed (PROTOCOL.md § 6).

With Tailscale on both devices and HTTPS enabled in its console, `tailscale serve --bg 4300` prints
the address to write here. Another proxy forwards to `http://127.0.0.1:4300`, WebSockets included.
Take the port out of the proxy while the access is off, and the former port when it changes: another
account of this computer could listen on it (SECURITY.md § 2.4).

---

### [auth] — Paired Browsers

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| token_ttl_days | number | `90` | Days a token issued by pairing stays valid after its last use; 0 never expires, for the pairings made while it is 0. Every hub start ends those tokens anyway, so a pairing lasts one hub run at most, unless its device was trusted when it paired (SECURITY.md § 2.4). The primary token in `auth.json` does not expire |

---

## Example config.toml

```toml
# ~/.config/lasterm/config.toml

[terminal]
font_family = "JetBrains Mono, Consolas, monospace"
font_size = 13
theme = "catppuccin-mocha"
cursor_style = "bar"
scrollback = 10000
env_mode = "inherit"
env = { EDITOR = "hx", PAGER = false }   # false removes the variable

[tabs]
new_tab_position = "afterActive"

[panes]
max_panes = 4

[title]
source = "dynamic"
max_length = 40
truncation = "middle"
window_title = true

[search]
position = "top-right"
history_size = 50

[appearance]
theme = "catppuccin-mocha"

[appearance.auto_switch]
enabled = true
dark_theme = "catppuccin-mocha"
light_theme = "one-half-light"

[appearance.opacity]
terminal = 95

[appearance.scrollbar]
style = "thin"

[gc]
dead_retention_hours = 48
```

---

## Notes

- Configuration keys use `snake_case` in TOML and `camelCase` in TypeScript. The codecs convert these names automatically. Entries inside `[keybindings]` use the exact quoted action IDs.
- Layers 3–4 (host/channel profiles) only support `[terminal]` keys. UI sections such as `[tabs]`, `[search]`, `[appearance]`, and `[gc]` are global-only.
- Setting a key to `null` in a profile JSON removes that key, causing resolution to fall back to the previous layer. Inside `env` it goes further: `null` on a variable removes the variable from the terminal's environment, whether an outer layer set it or the agent would have passed it on (`false` in `config.toml`).
- The `[terminal].wallpaper` value is a filename, not a path. Files must be placed in `$XDG_CONFIG_HOME/lasterm/` (or the platform equivalent) and served by the hub.

---

## Following PowerShell's directory

Lasterm keeps track of the directory each terminal is in, so that what it does with a terminal's
files, such as uploads, starts where you are. It learns it from what the shell writes at its prompt
(OSC 7, OSC 9;9 and the like), or by reading the shell's process. PowerShell cannot be read that
way: `Set-Location` moves its location, not its process directory. So PowerShell has to say where
it is, at every prompt. There are two ways, for PowerShell 7 (`pwsh`) and Windows PowerShell 5.1
(`powershell.exe`) alike.

**The switch: Report its directory.** In Settings › Profiles, a profile whose shell is `pwsh` or
`powershell` has a **Report its directory** box, off by default. When it is on, a Windows host
starts that PowerShell with `-NoExit -EncodedCommand` and the script below. The script runs after
your `$PROFILE`, keeps the prompt it set (a prompt theme's included), and has it write the directory
first. It also applies when the terminal restarts, and on remote Windows hosts, whose agent must be
as recent as the hub. It changes nothing when the profile's arguments run a command or a file
(`-Command`, `-File`, `-EncodedCommand`, a script's path) or hold one it does not know, and it does
nothing for other shells or on Linux hosts.

**The snippet, in `$PROFILE`.** This needs no switch, and it works in every terminal that loads the
profile, PowerShell 7 on Linux included. Open the profile with `notepad $PROFILE` (create it first
with `New-Item -Force $PROFILE` if it does not exist), and paste the contents of
[`report-directory.ps1`](../crates/lasterm-agent/src/report-directory.ps1) at the end, after anything
that sets your prompt. It is the very script the switch runs.

Windows PowerShell and PowerShell 7 have a profile each: paste it into both if you use both. Run
`. $PROFILE` to load it into the shell you are in. It wraps the prompt once, even when the profile
runs again or the switch is on as well. A prompt set later, after the snippet has run, reports
nothing (a theme switched in the shell, for example): run `. $PROFILE` once more.

**Remote hosts, over SSH.** Put the snippet in the profile of the account you log in with, on that
host. This covers both a host that Lasterm reaches over SSH and an `ssh` session you start inside a
terminal. The snippet prints nothing, so it is safe in the profile of an account the hub reaches
over SSH, which runs before each of the hub's commands there (see
[Configuring an SSH server](SSH_SERVER.md#windows-the-default-shell)). On a host that Lasterm
reaches, the switch works too.

**WSL, on a Windows host.** The agent reads no process directory there (only `cmd` is read on
Windows), so a `wsl.exe` terminal reports its directory too, as a Windows path that the files panel
lists through `\\wsl.localhost\<distro>\…`. Add this to `~/.bashrc` in the distribution:

```bash
_lasterm_cwd() { printf '\e]9;9;%s\e\\' "$(wslpath -w "$PWD")"; }
if [[ ${BLE_VERSION-} ]]; then blehook PRECMD+=_lasterm_cwd; else PROMPT_COMMAND=${PROMPT_COMMAND:+"$PROMPT_COMMAND; "}_lasterm_cwd; fi
_lasterm_cwd
```

With ble.sh loaded, a plain `PROMPT_COMMAND` reports only at the first prompt, so the snippet uses
its `PRECMD` hook there.

Until a terminal reports a directory, the files panel's **Follow** button is disabled, and its
tooltip says what makes it work; it turns on, and follows, with the first report.

**What it writes, and why OSC 7.** Before each prompt, the snippet writes
`ESC ] 7 ; file://<host>/<path> ESC \`, with the path percent-encoded, for example
`file://PC/C%3A/Users/me/My%20Files`. Lasterm also reads ConEmu's OSC 9;9, which Windows Terminal
documents for PowerShell, but OSC 9;9 carries a path and no host. OSC 7 names the host, so a
PowerShell reached by `ssh` inside a terminal says that it is on another machine, and Lasterm does
not take its directory for one on this host. A location that is not on the file system, such as
`HKCU:` or `Env:`, reports nothing, and Lasterm keeps the last directory it was told.
