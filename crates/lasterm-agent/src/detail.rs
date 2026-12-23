//! Detailed logging, which a hub turns on and off while the agent runs (#1339).
//!
//! **Wishes.** Each hub has at most one, set by `LOG_DETAIL`: a level and how
//! long it lasts. It outlives the hub's connection, and ends by itself on a
//! clock that runs on while the computer sleeps and that setting the time does
//! not move. The agent records at the most detailed wish in force.
//!
//! **A detail line is built here, never copied from a usual one.** What a line
//! may hold is what [`Value`] can be made from: numbers, words written in this
//! program, ids of the shape hubs and agents generate, a program's file name.
//! Text from anywhere else has no way in: no path, no title, no error text, no
//! input, no output. The usual logs are `tracing`'s, and go on as they were; a
//! site worth both says it to both.
//!
//! **What a terminal repeats is counted**, not listed: one line per connection,
//! terminal and type every [`EVERY`], and one more when the terminal ends, the
//! connection closes or recording ends. **Typing is only told**: one line, then
//! none for [`EVERY`], and no number, since a rhythm or a length says something
//! of what was typed.
//!
//! **Nothing here waits for a disk.** Lines go to a queue bounded in bytes that
//! a thread of its own writes (`detail_files.rs`). Lines that cannot be written
//! are dropped, and the usual log says so once per recording.

use std::collections::{HashMap, VecDeque};
use std::io;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex, MutexGuard, OnceLock, PoisonError};
use std::time::{Duration, Instant, SystemTime};

use serde::ser::SerializeMap;
use serde::{Deserialize, Serialize, Serializer};

use crate::detail_files::{DetailFiles, Sink};
use crate::handler::{ConnectionRef, FrameSender, Outgoing};
use crate::owner::OwnerId;
use crate::protocol::{HubToAgent, LogDetail};

/// How often a terminal's repeated messages, or its typing, make a line.
const EVERY: Duration = Duration::from_secs(10);

/// What the two running clocks may differ by between two looks without a sleep:
/// far more than what either is precise to.
const ASLEEP: Duration = Duration::from_millis(500);

/// How long one write may take before detail counts as being lost.
const WRITE_STUCK_AFTER: Duration = Duration::from_secs(5);

/// How often the clock is looked at while something is recorded.
const LOOK_EVERY: Duration = Duration::from_secs(1);

/// What waits to be written, at most.
const QUEUE_BYTES: usize = 1024 * 1024;

/// How long the agent's exit waits for the last lines.
const FINISH_WITHIN: Duration = Duration::from_secs(1);

/// The longest file name a line holds.
const NAME_CHARS: usize = 128;

/// What stands for a value that is not of a known shape.
const OTHER: &str = "other";

// ─── What a line is made of ───────────────────────────────────────────────────

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum Level {
    Trace,
    Debug,
    Info,
    Warn,
    Error,
}

impl Level {
    fn as_str(self) -> &'static str {
        match self {
            Self::Trace => "TRACE",
            Self::Debug => "DEBUG",
            Self::Info => "INFO",
            Self::Warn => "WARN",
            Self::Error => "ERROR",
        }
    }
}

/// A value a detail line may hold. There is no conversion from a `String`: text
/// goes through [`id`], [`program`] or [`kind`], or is a word of this program.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Value(Admitted);

#[derive(Clone, Debug, PartialEq)]
enum Admitted {
    Number(i64),
    Word(&'static str),
    Text(String),
    Texts(Vec<String>),
}

impl Serialize for Value {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match &self.0 {
            Admitted::Number(number) => serializer.serialize_i64(*number),
            Admitted::Word(word) => serializer.serialize_str(word),
            Admitted::Text(text) => serializer.serialize_str(text),
            Admitted::Texts(texts) => texts.serialize(serializer),
        }
    }
}

macro_rules! numbers {
    ($($number:ty),*) => {$(
        impl From<$number> for Value {
            fn from(number: $number) -> Self {
                Self(Admitted::Number(i64::try_from(number).unwrap_or(i64::MAX)))
            }
        }
    )*};
}
numbers!(i32, u16, u32, u64, usize);

impl From<&'static str> for Value {
    fn from(word: &'static str) -> Self {
        Self(Admitted::Word(word))
    }
}

impl From<&OwnerId> for Value {
    fn from(owner: &OwnerId) -> Self {
        Self(Admitted::Text(owner.short().to_owned()))
    }
}

/// An id from either side of the connection: itself when it is a ULID, which is
/// what hubs and agents generate, and else only [`OTHER`].
pub(crate) fn id(id: &str) -> Value {
    Value(match known_id(id) {
        OTHER => Admitted::Word(OTHER),
        id => Admitted::Text(id.to_owned()),
    })
}

fn known_id(id: &str) -> &str {
    let bytes = id.as_bytes();
    let ulid = bytes.len() == 26
        && matches!(bytes[0], b'0'..=b'7')
        && bytes.iter().all(|byte| {
            byte.is_ascii_alphanumeric()
                && !matches!(byte.to_ascii_uppercase(), b'I' | b'L' | b'O' | b'U')
        });
    if ulid {
        id
    } else {
        OTHER
    }
}

/// A program by its file name alone: its folder is the user's.
pub(crate) fn program(path: &str) -> Value {
    Value(Admitted::Text(
        program_name(path).chars().take(NAME_CHARS).collect(),
    ))
}

/// What follows the last separator of `path`, of Windows or of Unix whichever
/// system this is.
pub(crate) fn program_name(path: &str) -> &str {
    path.rsplit(['/', '\\']).next().unwrap_or_default()
}

/// The category of an I/O error, never its text.
pub(crate) fn kind(error: &io::Error) -> Value {
    Value(Admitted::Text(format!("{:?}", error.kind())))
}

/// An error code of the protocol: one this agent knows, or [`OTHER`].
fn known_code(code: &str) -> &'static str {
    const CODES: &[&str] = &[
        "SHELL_NOT_FOUND",
        "PERMISSION_DENIED",
        "PTY_SPAWN_FAILED",
        "ELEVATION_PASSWORD_REQUIRED",
        "ELEVATION_CUSTOM_CMD_MISSING",
        "ELEVATION_FAILED",
        "INVALID_MESSAGE",
        "CHANNEL_NOT_FOUND",
        "CHANNEL_EXISTS",
        "AUTH_REQUIRED",
        "AUTH_INVALID",
        "DISPLACED",
        "OTHER_HUBS_HOLD_CHANNELS",
        "INPUT_DROPPED",
        "NOT_FOUND",
        "NOT_A_DIRECTORY",
        "FILE_ACCESS_FAILED",
    ];
    CODES
        .iter()
        .find(|known| **known == code)
        .copied()
        .unwrap_or(OTHER)
}

pub(crate) type Fields = Vec<(&'static str, Value)>;

/// Write a line to the detail, when it records at `level`:
/// `detail!(Info, "terminal started", channel_id = id(&channel), pid = pid)`.
macro_rules! detail {
    ($level:ident, $message:literal $(, $name:ident = $value:expr)* $(,)?) => {
        if let Some(detail) = $crate::detail::recording() {
            detail.note(
                $crate::detail::Level::$level,
                $message,
                vec![$((stringify!($name), $crate::detail::Value::from($value))),*],
            );
        }
    };
}
pub(crate) use detail;

/// A line on its way to the file.
struct Line {
    at: SystemTime,
    level: Level,
    message: &'static str,
    fields: Fields,
}

impl Line {
    /// The shape the agent's usual JSON lines have.
    fn to_json(&self) -> Vec<u8> {
        struct Body<'a>(&'a Line);
        impl Serialize for Body<'_> {
            fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                let mut map = serializer.serialize_map(None)?;
                map.serialize_entry("message", self.0.message)?;
                for (name, value) in &self.0.fields {
                    map.serialize_entry(name, value)?;
                }
                map.end()
            }
        }
        #[derive(Serialize)]
        struct Whole<'a> {
            timestamp: String,
            level: &'static str,
            fields: Body<'a>,
        }
        let mut json = serde_json::to_vec(&Whole {
            timestamp: crate::handler::iso(self.at),
            level: self.level.as_str(),
            fields: Body(self),
        })
        .unwrap_or_default();
        json.push(b'\n');
        json
    }
}

// ─── Messages ─────────────────────────────────────────────────────────────────

/// How a message type shows in the detail.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Shown {
    /// A line each.
    Listed,
    /// Counted per terminal.
    Counted,
    /// Counted per connection.
    CountedForConnection,
    /// Only told: it says something of what is typed.
    Typing,
}

/// The type of a message, as a word of this program, and how it shows.
fn message_type(name: &str) -> (&'static str, Shown) {
    const TYPES: &[(&str, Shown)] = &[
        ("HELLO", Shown::Listed),
        ("AUTH", Shown::Listed),
        ("SPAWN", Shown::Listed),
        ("SPAWN_OK", Shown::Listed),
        ("SPAWN_ERR", Shown::Listed),
        ("ATTACH", Shown::Listed),
        ("ATTACH_OK", Shown::Listed),
        ("CHANNEL_EXIT", Shown::Listed),
        ("DESTROY", Shown::Listed),
        ("AGENT_CHANNEL_STATE", Shown::Listed),
        ("CHANNEL_STATE_END", Shown::Listed),
        ("ENV_QUERY", Shown::Listed),
        ("ENV", Shown::Listed),
        ("FILES_LIST", Shown::Listed),
        ("FILES_STAT", Shown::Listed),
        ("FILES_ENTRIES", Shown::Listed),
        ("FILES_ERR", Shown::Listed),
        ("CWD_QUERY", Shown::Listed),
        ("STOP", Shown::Listed),
        ("STOP_ACCEPTED", Shown::Listed),
        ("ERROR", Shown::Listed),
        ("LOG", Shown::Listed),
        ("LOG_DETAIL", Shown::Listed),
        ("OUTPUT", Shown::Counted),
        ("RESIZE", Shown::Counted),
        ("SNAPSHOT_REQ", Shown::Counted),
        ("SNAPSHOT_RES", Shown::Counted),
        ("BELL", Shown::Counted),
        ("TITLE_CHANGE", Shown::Counted),
        ("PROCESS_TITLE", Shown::Counted),
        ("NOTIFICATION", Shown::Counted),
        ("CWD_CHANGE", Shown::Counted),
        ("HEARTBEAT", Shown::CountedForConnection),
        ("HEARTBEAT_ACK", Shown::CountedForConnection),
        ("INPUT", Shown::Typing),
        ("PASTE", Shown::Typing),
        ("PASTE_CANCEL", Shown::Typing),
        ("PASTE_ACK", Shown::Typing),
        ("PASTE_CLOSED", Shown::Typing),
    ];
    TYPES
        .iter()
        .find(|(known, _)| *known == name)
        .copied()
        .unwrap_or((OTHER, Shown::Listed))
}

/// What the detail needs of a message: nothing else of it goes further.
struct Message {
    name: &'static str,
    shown: Shown,
    /// Its terminal's id as it came: [`id`] says what of it is shown.
    channel_id: Option<String>,
    /// The bytes a terminal printed, of an OUTPUT.
    printed: Option<usize>,
    code: Option<&'static str>,
    /// What it refuses, of what a hub can repeat: see [`Outgoing::refusal_of`].
    refusal_of: Option<&'static str>,
    fields: Fields,
}

impl Message {
    /// A message a hub sent.
    fn read(message: &HubToAgent) -> Self {
        let mut code = None;
        let mut fields = Vec::new();
        let (name, channel_id, request_id) = match message {
            HubToAgent::Auth { .. } => ("AUTH", None, None),
            HubToAgent::Spawn {
                request_id,
                channel_id,
                shell,
                args,
                env,
                env_unset,
                cols,
                rows,
                ..
            } => {
                if let Some(shell) = shell {
                    fields.push(("program", program(shell)));
                }
                fields.extend([
                    ("arg_count", args.as_ref().map_or(0, Vec::len).into()),
                    ("env_count", env.as_ref().map_or(0, HashMap::len).into()),
                    (
                        "env_unset_count",
                        env_unset.as_ref().map_or(0, Vec::len).into(),
                    ),
                    ("cols", (*cols).into()),
                    ("rows", (*rows).into()),
                ]);
                ("SPAWN", channel_id.as_deref(), Some(request_id.as_str()))
            }
            HubToAgent::EnvQuery { request_id, .. } => {
                ("ENV_QUERY", None, Some(request_id.as_str()))
            }
            HubToAgent::Input { channel_id, .. } => ("INPUT", Some(channel_id.as_str()), None),
            HubToAgent::Paste { channel_id, .. } => ("PASTE", Some(channel_id.as_str()), None),
            HubToAgent::PasteCancel { channel_id, .. } => {
                ("PASTE_CANCEL", Some(channel_id.as_str()), None)
            }
            HubToAgent::Resize { channel_id, .. } => ("RESIZE", Some(channel_id.as_str()), None),
            HubToAgent::SnapshotReq { channel_id } => {
                ("SNAPSHOT_REQ", Some(channel_id.as_str()), None)
            }
            HubToAgent::Attach {
                channel_id,
                request_id,
            } => ("ATTACH", Some(channel_id.as_str()), request_id.as_deref()),
            HubToAgent::Destroy { channel_id } => ("DESTROY", Some(channel_id.as_str()), None),
            HubToAgent::FilesList { request_id, .. } => {
                ("FILES_LIST", None, Some(request_id.as_str()))
            }
            HubToAgent::FilesStat { request_id, .. } => {
                ("FILES_STAT", None, Some(request_id.as_str()))
            }
            HubToAgent::CwdQuery { channel_id } => ("CWD_QUERY", Some(channel_id.as_str()), None),
            HubToAgent::Heartbeat { .. } => ("HEARTBEAT", None, None),
            HubToAgent::Stop { .. } => ("STOP", None, None),
            HubToAgent::LogDetail(_) => ("LOG_DETAIL", None, None),
            HubToAgent::Error {
                code: theirs,
                channel_id,
                ..
            } => {
                code = Some(known_code(theirs));
                // What the frame reader makes of a frame it cannot decode: not
                // an ERROR the hub sent.
                let name = if theirs == "INVALID_MESSAGE" {
                    OTHER
                } else {
                    "ERROR"
                };
                (name, channel_id.as_deref(), None)
            }
        };
        if let Some(request_id) = request_id {
            fields.push(("request_id", id(request_id)));
        }
        let (name, shown) = message_type(name);
        Self {
            name,
            shown,
            channel_id: channel_id.map(str::to_owned),
            printed: None,
            refusal_of: None,
            code,
            fields,
        }
    }

    /// A message this agent gives a connection, from its encoded frame: what a
    /// hub that was away is owed is kept encoded.
    fn given(frame: &[u8]) -> Self {
        #[derive(Default, Deserialize)]
        #[serde(default)]
        struct Head<'a> {
            #[serde(rename = "type", borrow)]
            name: &'a str,
            #[serde(borrow)]
            channel_id: Option<&'a str>,
            #[serde(borrow)]
            request_id: Option<&'a str>,
            #[serde(borrow)]
            code: Option<&'a str>,
            #[serde(borrow)]
            data: Option<&'a serde_bytes::Bytes>,
            #[serde(borrow)]
            agent_version: Option<&'a str>,
            #[serde(borrow)]
            available_shells: Option<Vec<&'a str>>,
        }
        let head: Head = frame
            .get(4..)
            .and_then(|payload| rmp_serde::from_slice(payload).ok())
            .unwrap_or_default();
        let mut fields = Vec::new();
        if let Some(request_id) = head.request_id {
            fields.push(("request_id", id(request_id)));
        }
        if head.agent_version.is_some() {
            fields.push(("agent_version", env!("CARGO_PKG_VERSION").into()));
        }
        if let Some(shells) = head.available_shells {
            let names = shells
                .into_iter()
                .map(|shell| program_name(shell).chars().take(NAME_CHARS).collect())
                .collect();
            fields.push(("shells", Value(Admitted::Texts(names))));
        }
        let (name, shown) = message_type(head.name);
        Self {
            name,
            shown,
            // Empty on a LOG about no terminal.
            channel_id: head
                .channel_id
                .filter(|id| !id.is_empty())
                .map(str::to_owned),
            refusal_of: None,
            printed: head.data.map(|data| data.len()),
            code: head.code.map(known_code),
            fields,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum Way {
    Received,
    Sent,
}

impl Way {
    fn message(self) -> &'static str {
        match self {
            Self::Received => "message received",
            Self::Sent => "message sent",
        }
    }

    fn counted(self) -> &'static str {
        match self {
            Self::Received => "messages received",
            Self::Sent => "messages sent",
        }
    }
}

// ─── Wishes, counts and delays ────────────────────────────────────────────────

/// A moment on both clocks: `running` runs on during a sleep and is not moved
/// by setting the time; `wall` is what a line shows.
#[derive(Clone, Copy, Debug)]
struct Moment {
    running: Duration,
    /// As `running`, but stopped while the computer sleeps.
    awake: Duration,
    wall: SystemTime,
}

struct Wish {
    level: Level,
    /// On the running clock.
    until: Duration,
}

#[derive(Clone, PartialEq, Eq, Hash)]
struct CountKey {
    connection: u64,
    way: Way,
    name: &'static str,
    channel: Option<String>,
}

struct Count {
    since: Duration,
    messages: u64,
    /// The bytes printed, of OUTPUT.
    printed: Option<u64>,
}

/// What is recorded and at what level, without a clock, a thread or a file of
/// its own.
#[derive(Default)]
struct Core {
    /// Before it no count and no delay is over, so that a message need not look
    /// at those of every terminal.
    nothing_before: Duration,
    /// The last look, at most a second old while something is recorded.
    looked: Option<Moment>,
    wishes: HashMap<OwnerId, Wish>,
    counts: HashMap<CountKey, Count>,
    /// When each kind of line about a terminal was last written, kept until its
    /// delay is over, through an off and on again.
    told: HashMap<(&'static str, String), Duration>,
    /// Lines for the queue.
    lines: Vec<Line>,
    /// Recording ended: the file is to be closed after these lines.
    ended: bool,
    /// The usual log has said that this recording loses lines.
    loss_said: bool,
    /// It has still to say so.
    loss_to_say: bool,
}

/// Of the refusals of what someone types.
pub(crate) const TYPING: &str = "typing";

impl Core {
    /// The level recorded at, `None` when nothing is.
    fn level(&self) -> Option<Level> {
        self.wishes.values().map(|wish| wish.level).min()
    }

    fn records(&self, level: Level) -> bool {
        self.level().is_some_and(|recorded| level >= recorded)
    }

    /// Bring the state to `now`: end the wishes that are over, write the counts
    /// that are due. Everything below runs after it, so that what comes first
    /// after an end, or after a wake, finds the end itself.
    fn settle(&mut self, now: Moment) {
        // Seen by the clock thread each second, a sleep that began or ended in
        // the same second as the end counts as one that passed it.
        let slept = self.looked.replace(now).is_some_and(|last| {
            let passed = now.running.saturating_sub(last.running);
            passed.saturating_sub(now.awake.saturating_sub(last.awake)) > ASLEEP
        });
        let last_end = self.wishes.values().map(|wish| wish.until).max();
        self.wishes.retain(|_, wish| now.running < wish.until);
        match last_end {
            Some(end) if self.wishes.is_empty() => {
                let late = now.running.saturating_sub(end);
                if slept {
                    self.counts.clear();
                }
                // Of what came before the end, and timed no later than it.
                let end = Moment {
                    running: end,
                    awake: now.awake,
                    wall: now.wall.checked_sub(late).unwrap_or(now.wall),
                };
                self.end(end);
            }
            Some(_) if now.running >= self.nothing_before => {
                self.write_counts(now, |_, count| {
                    now.running.saturating_sub(count.since) >= EVERY
                });
                self.told
                    .retain(|_, at| now.running.saturating_sub(*at) < EVERY);
                // What starts from now on is over no sooner than this.
                let running = self.counts.values().map(|count| &count.since);
                self.nothing_before = running
                    .chain(self.told.values())
                    .min()
                    .map_or(now.running, |since| *since)
                    + EVERY;
            }
            _ => {}
        }
    }

    /// When something is next due by itself.
    fn next_due(&self) -> Option<Duration> {
        let ends = self.wishes.values().map(|wish| wish.until);
        let counts = self.counts.values().map(|count| count.since + EVERY);
        ends.chain(counts).min()
    }

    /// Recording ends: the counts under way are its last lines.
    fn end(&mut self, at: Moment) {
        self.write_counts(at, |_, _| true);
        self.ended = true;
    }

    fn wish(&mut self, owner: &OwnerId, wish: LogDetail, now: Moment) {
        let Some((level, lasts)) = (match wish {
            LogDetail::Off {} => None,
            LogDetail::Debug { remaining_ms } => Some((Level::Debug, remaining_ms)),
            LogDetail::Trace { remaining_ms } => Some((Level::Trace, remaining_ms)),
        }) else {
            if self.wishes.remove(owner).is_some() && self.wishes.is_empty() {
                self.end(now);
            }
            return;
        };
        let starts = self.wishes.is_empty();
        self.wishes.insert(
            owner.clone(),
            Wish {
                level,
                until: now.running + Duration::from_millis(lasts.get()),
            },
        );
        if starts {
            self.loss_said = false;
            self.told
                .retain(|_, at| now.running.saturating_sub(*at) < EVERY);
            self.line(
                now,
                Level::Info,
                "detailed logging started",
                vec![("agent_version", env!("CARGO_PKG_VERSION").into())],
            );
        }
    }

    fn line(&mut self, at: Moment, level: Level, message: &'static str, fields: Fields) {
        if self.records(level) {
            self.lines.push(Line {
                at: at.wall,
                level,
                message,
                fields,
            });
        }
    }

    /// A line about something a terminal can repeat: one, then none of that
    /// kind for that terminal for [`EVERY`].
    fn tell(
        &mut self,
        now: Moment,
        level: Level,
        what: &'static str,
        channel: &str,
        message: &'static str,
        fields: Fields,
    ) {
        if !self.records(level) {
            return;
        }
        let key = (what, channel.to_owned());
        if self
            .told
            .get(&key)
            .is_some_and(|at| now.running.saturating_sub(*at) < EVERY)
        {
            return;
        }
        self.told.insert(key, now.running);
        let mut all = vec![("channel_id", id(channel))];
        all.extend(fields);
        self.line(now, level, message, all);
    }

    fn message(&mut self, way: Way, connection: u64, message: Message, now: Moment) {
        if self.level().is_none() {
            return;
        }
        let Message {
            name, shown, code, ..
        } = message;
        let channel = message.channel_id.as_deref().unwrap_or(OTHER);
        match shown {
            Shown::Typing => {
                return self.tell(
                    now,
                    Level::Debug,
                    name,
                    channel,
                    way.message(),
                    vec![("type", name.into())],
                );
            }
            // One answers each INPUT, or each RESIZE, of a terminal that is gone.
            Shown::Listed if message.refusal_of.is_some() => {
                let refused = message.refusal_of.unwrap_or(OTHER);
                return self.refused(now, refused, code.unwrap_or(OTHER), channel, way.message());
            }
            Shown::Counted | Shown::CountedForConnection => {
                let channel = (shown == Shown::Counted).then(|| channel.to_owned());
                let count = self
                    .counts
                    .entry(CountKey {
                        connection,
                        way,
                        name,
                        channel,
                    })
                    .or_insert(Count {
                        since: now.running,
                        messages: 0,
                        printed: None,
                    });
                count.messages += 1;
                if let Some(printed) = message.printed {
                    *count.printed.get_or_insert(0) += printed as u64;
                }
                return;
            }
            Shown::Listed => {}
        }
        let mut fields = vec![("type", name.into()), ("connection", connection.into())];
        if let Some(channel) = &message.channel_id {
            fields.push(("channel_id", id(channel)));
        }
        if let Some(code) = code {
            fields.push(("code", code.into()));
        }
        fields.extend(message.fields);
        self.line(now, Level::Debug, way.message(), fields);
        if name == "CHANNEL_EXIT" {
            self.write_counts(now, |key, _| {
                key.connection == connection && key.channel.as_deref() == Some(channel)
            });
        }
    }

    /// What a terminal did not take, and the ERROR that says so: one kind of
    /// line, whatever the code.
    fn refused(
        &mut self,
        now: Moment,
        what: &'static str,
        code: &'static str,
        channel: &str,
        message: &'static str,
    ) {
        self.tell(
            now,
            Level::Debug,
            what,
            channel,
            message,
            vec![("type", "ERROR".into()), ("code", code.into())],
        );
    }

    /// Write the counts `which` picks, and start them again from zero.
    fn write_counts(&mut self, now: Moment, which: impl Fn(&CountKey, &Count) -> bool) {
        let mut due: Vec<(CountKey, Count)> = self
            .counts
            .extract_if(|key, count| which(key, count))
            .collect();
        due.sort_by_key(|(_, count)| count.since);
        for (key, count) in due {
            let over = now.running.saturating_sub(count.since).as_millis() as u64;
            let mut fields = vec![
                ("type", key.name.into()),
                ("connection", key.connection.into()),
            ];
            if let Some(channel) = &key.channel {
                fields.push(("channel_id", id(channel)));
            }
            fields.push(("count", count.messages.into()));
            if let Some(printed) = count.printed {
                fields.push(("bytes", printed.into()));
            }
            fields.push(("over_ms", over.into()));
            // Whatever is in force: a count under way is of a recording.
            self.lines.push(Line {
                at: now.wall,
                level: Level::Debug,
                message: key.way.counted(),
                fields,
            });
        }
    }
}

// ─── The queue and its writer ─────────────────────────────────────────────────

enum Item {
    Line(Vec<u8>),
    /// Recording ended.
    Close,
    /// Everything before it has been written.
    Written(mpsc::Sender<()>),
}

#[derive(Default)]
struct Waiting {
    items: VecDeque<Item>,
    bytes: usize,
    /// How many items the writer has taken.
    taken: u64,
    /// Whether it is still at the last one.
    writing: bool,
}

#[derive(Default)]
struct Queue {
    waiting: Mutex<Waiting>,
    filled: Condvar,
}

impl Queue {
    /// Add an item; a line past the bound is refused.
    fn push(&self, item: Item) -> bool {
        let mut waiting = lock(&self.waiting);
        if let Item::Line(line) = &item {
            if waiting.bytes + line.len() > QUEUE_BYTES {
                return false;
            }
            waiting.bytes += line.len();
        }
        // One closes the file as well as two: only lines count against the bound.
        if matches!(
            (&item, waiting.items.back()),
            (Item::Close, Some(Item::Close))
        ) {
            return true;
        }
        waiting.items.push_back(item);
        self.filled.notify_one();
        true
    }

    /// The item being written, by its number.
    fn writing(&self) -> Option<u64> {
        let waiting = lock(&self.waiting);
        waiting.writing.then_some(waiting.taken)
    }

    /// Whether the writer has anything left to do.
    fn is_busy(&self) -> bool {
        let waiting = lock(&self.waiting);
        waiting.writing || !waiting.items.is_empty()
    }

    fn take(&self) -> Item {
        let mut waiting = lock(&self.waiting);
        loop {
            if let Some(item) = waiting.items.pop_front() {
                if let Item::Line(line) = &item {
                    waiting.bytes -= line.len();
                }
                waiting.taken += 1;
                waiting.writing = true;
                return item;
            }
            waiting = self
                .filled
                .wait(waiting)
                .unwrap_or_else(PoisonError::into_inner);
        }
    }
}

/// A poisoned lock holds state worth keeping: a log must not end an agent.
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

// ─── The recorder ─────────────────────────────────────────────────────────────

type Clock = Box<dyn Fn() -> Moment + Send + Sync>;

pub(crate) struct Detail {
    clock: Clock,
    /// Whether anything is recorded, for the sites that need not lock.
    on: AtomicBool,
    core: Mutex<Core>,
    /// Told when something new is due by itself.
    due: Condvar,
    queue: Queue,
    /// Taken by the writer, which starts at the first wish.
    sink: Mutex<Option<Box<dyn Sink>>>,
}

static DETAIL: OnceLock<Arc<Detail>> = OnceLock::new();

/// Let hubs turn detailed logging on in this process, into `dir`. Without a
/// folder, a wish is taken all the same, and the usual log says it is lost.
pub(crate) fn install(dir: Option<PathBuf>) {
    let _ = DETAIL.set(Detail::new(Box::new(now), sink_for(dir)));
}

fn sink_for(dir: Option<PathBuf>) -> Box<dyn Sink> {
    match dir {
        Some(dir) => Box::new(DetailFiles::new(dir)),
        None => Box::new(NoFolder),
    }
}

/// The sink of an agent that cannot tell where its logs go.
struct NoFolder;

impl Sink for NoFolder {
    fn write_line(&mut self, _line: &[u8]) -> io::Result<()> {
        Err(io::Error::new(
            io::ErrorKind::NotFound,
            "the logs folder is unknown",
        ))
    }
    fn close(&mut self) {}
}

/// The recorder, while it records.
pub(crate) fn recording() -> Option<&'static Arc<Detail>> {
    DETAIL
        .get()
        .filter(|detail| detail.on.load(Ordering::Acquire))
}

/// Take a hub's LOG_DETAIL, unless its connection has been replaced.
pub(crate) fn wish(owner: &OwnerId, connection: &ConnectionRef, wish: LogDetail) {
    if let Some(detail) = DETAIL.get() {
        detail.wish(owner, connection, wish);
    }
}

/// Messages read from a hub's connection, in order, before any is dealt with:
/// one that takes long does not hold back the count of the next. A LOG_DETAIL
/// decides whether those behind it are recorded: they wait until it is taken.
pub(crate) fn read<'a>(connection: u64, messages: impl IntoIterator<Item = &'a HubToAgent>) {
    for message in messages {
        if matches!(message, HubToAgent::LogDetail(_)) {
            return;
        }
        received(connection, message);
    }
}

/// A message read from a hub's connection. A LOG_DETAIL is left to [`wish`],
/// whose line is judged once it is taken.
pub(crate) fn received(connection: u64, message: &HubToAgent) {
    if matches!(message, HubToAgent::LogDetail(_)) {
        return;
    }
    if let Some(detail) = recording() {
        detail.received(connection, message);
    }
}

/// Give a frame to `to`'s connection with `give`, and record it if that
/// succeeds.
pub(crate) fn sending<E>(
    to: &FrameSender,
    out: Outgoing,
    give: impl FnOnce(Outgoing) -> Result<(), E>,
) -> Result<(), E> {
    match recording() {
        Some(detail) => detail.sending(to, out, give),
        None => give(out),
    }
}

/// Input that a terminal did not take.
pub(crate) fn input_refused(channel_id: &str) {
    if let Some(detail) = recording() {
        detail.with(|core, now| {
            core.refused(now, TYPING, "INPUT_DROPPED", channel_id, "input refused");
        });
    }
}

/// A line about something a terminal can repeat: `what` names its kind.
pub(crate) fn tell(
    level: Level,
    what: &'static str,
    channel_id: &str,
    message: &'static str,
    fields: Fields,
) {
    if let Some(detail) = recording() {
        detail.with(|core, now| core.tell(now, level, what, channel_id, message, fields));
    }
}

/// A connection closed: its counts under way are its last lines, whatever a
/// slow request still answers on it.
pub(crate) fn closed(connection: &FrameSender, reason: &'static str) {
    if let Some(detail) = DETAIL.get() {
        detail.closed(connection, reason);
    }
}

/// The agent is ending: write the counts under way, and wait for what is queued
/// to be written, within [`FINISH_WITHIN`].
pub(crate) fn finish() {
    if let Some(detail) = DETAIL.get() {
        detail.finish();
    }
}

impl Detail {
    fn new(clock: Clock, sink: Box<dyn Sink>) -> Arc<Self> {
        Arc::new(Self {
            clock,
            on: AtomicBool::new(false),
            core: Mutex::default(),
            due: Condvar::new(),
            queue: Queue::default(),
            sink: Mutex::new(Some(sink)),
        })
    }

    /// Run `act` on the state as it is now, then hand its lines to the queue,
    /// in the order they were made.
    fn with<T>(&self, act: impl FnOnce(&mut Core, Moment) -> T) -> T {
        let mut core = lock(&self.core);
        // Read under the lock: a line never has a time before the last one's.
        let now = (self.clock)();
        core.settle(now);
        let done = act(&mut core, now);
        let mut kept = true;
        for line in std::mem::take(&mut core.lines) {
            kept &= self.queue.push(Item::Line(line.to_json()));
        }
        if std::mem::take(&mut core.ended) {
            self.queue.push(Item::Close);
        }
        self.on.store(core.level().is_some(), Ordering::Release);
        if !kept && !std::mem::replace(&mut core.loss_said, true) {
            // Left to the clock thread: the usual log may be on the same disk
            // that does not answer, and a terminal must not wait for it.
            core.loss_to_say = true;
            self.due.notify_one();
        }
        done
    }

    /// Lines are lost, for a reason the writer or the clock found. Said once per
    /// recording.
    fn lost(&self, reason: &str) {
        if !std::mem::replace(&mut lock(&self.core).loss_said, true) {
            say_lost(reason);
        }
    }

    pub(crate) fn note(&self, level: Level, message: &'static str, fields: Fields) {
        self.with(|core, now| core.line(now, level, message, fields));
    }

    fn received(&self, connection: u64, message: &HubToAgent) {
        self.with(|core, now| {
            core.message(Way::Received, connection, Message::read(message), now);
        });
    }

    /// One step under the lock, so that the counts an end writes hold exactly
    /// what was given before it. `give` only queues.
    fn sending<E>(
        &self,
        to: &FrameSender,
        out: Outgoing,
        give: impl FnOnce(Outgoing) -> Result<(), E>,
    ) -> Result<(), E> {
        // Read before the lock, which every terminal takes.
        let message = Message {
            refusal_of: out.refusal_of,
            ..Message::given(&out.frame)
        };
        self.with(|core, now| {
            give(out)?;
            if !to.is_closed() {
                core.message(Way::Sent, to.connection(), message, now);
            }
            Ok(())
        })
    }

    fn closed(&self, connection: &FrameSender, reason: &'static str) {
        self.with(|core, now| {
            connection.close();
            let id = connection.connection();
            core.line(
                now,
                Level::Debug,
                "connection closed",
                vec![("connection", id.into()), ("reason", reason.into())],
            );
            core.write_counts(now, |key, _| key.connection == id);
        });
    }

    fn wish(self: &Arc<Self>, owner: &OwnerId, connection: &ConnectionRef, wish: LogDetail) {
        self.with(|core, now| {
            // In the same step as the change, so that no newer connection of
            // this hub can have said something else in between.
            let in_force = !connection.is_displaced();
            if in_force {
                core.wish(owner, wish, now);
            }
            core.message(
                Way::Received,
                connection.id,
                Message::read(&HubToAgent::LogDetail(wish)),
                now,
            );
            if in_force {
                let mut fields = vec![
                    ("connection", connection.id.into()),
                    ("owner", owner.into()),
                ];
                fields.extend(match wish {
                    LogDetail::Off {} => vec![("wish", Value::from("off"))],
                    LogDetail::Debug { remaining_ms } => {
                        vec![
                            ("wish", "debug".into()),
                            ("remaining_ms", remaining_ms.get().into()),
                        ]
                    }
                    LogDetail::Trace { remaining_ms } => {
                        vec![
                            ("wish", "trace".into()),
                            ("remaining_ms", remaining_ms.get().into()),
                        ]
                    }
                });
                core.line(now, Level::Trace, "detailed logging request taken", fields);
            }
        });
        if !matches!(wish, LogDetail::Off {}) {
            self.start();
        }
        self.due.notify_one();
        tracing::trace!(connection_id = connection.id, ?wish, "LOG_DETAIL read");
    }

    /// Start the writer and the clock, at the first wish: a hub that never asks,
    /// or only says `off`, costs neither.
    fn start(self: &Arc<Self>) {
        let Some(sink) = lock(&self.sink).take() else {
            return;
        };
        let (writer, clock) = (Arc::clone(self), Arc::clone(self));
        let started = std::thread::Builder::new()
            .name("detail-writer".into())
            .spawn(move || writer.write(sink))
            .and_then(|_| {
                std::thread::Builder::new()
                    .name("detail-clock".into())
                    .spawn(move || clock.keep_time())
            });
        if let Err(error) = started {
            self.lost(&error.to_string());
        }
    }

    fn write(&self, mut sink: Box<dyn Sink>) {
        loop {
            match self.queue.take() {
                Item::Line(line) => {
                    if let Err(error) = sink.write_line(&line) {
                        self.lost(&error.to_string());
                    }
                }
                Item::Close => sink.close(),
                Item::Written(told) => {
                    let _ = told.send(());
                }
            }
            lock(&self.queue.waiting).writing = false;
        }
    }

    /// End the wishes and write the counts nothing else comes to end or write,
    /// and see a write that does not return.
    fn keep_time(&self) {
        let mut same_write: Option<(u64, Instant)> = None;
        loop {
            {
                let core = lock(&self.core);
                let now = (self.clock)().running;
                // At most a second at a time: a wait does not count a sleep.
                let wait = match core.next_due() {
                    _ if core.loss_to_say => Some(Duration::ZERO),
                    Some(due) => Some(due.saturating_sub(now).min(LOOK_EVERY)),
                    None => self.queue.is_busy().then_some(LOOK_EVERY),
                };
                let _core = match wait {
                    Some(wait) => {
                        self.due
                            .wait_timeout(core, wait)
                            .unwrap_or_else(PoisonError::into_inner)
                            .0
                    }
                    None => self.due.wait(core).unwrap_or_else(PoisonError::into_inner),
                };
            }
            if self.with(|core, _| std::mem::take(&mut core.loss_to_say)) {
                say_lost("more came than could be written");
            }
            same_write = match (self.queue.writing(), same_write) {
                (Some(write), Some((seen, since))) if write == seen => {
                    if since.elapsed() > WRITE_STUCK_AFTER {
                        self.lost("a write does not return");
                    }
                    Some((seen, since))
                }
                (write, _) => write.map(|write| (write, Instant::now())),
            };
        }
    }

    fn finish(&self) {
        // Never asked: no writer to wait for.
        if lock(&self.sink).is_some() {
            return;
        }
        self.with(|core, now| {
            if core.level().is_some() {
                core.wishes.clear();
                core.end(now);
            }
        });
        let (told, written) = mpsc::channel();
        self.queue.push(Item::Written(told));
        let _ = written.recv_timeout(FINISH_WITHIN);
    }
}

fn say_lost(reason: &str) {
    tracing::error!(reason, "detailed logging is losing lines");
}

/// Both clocks, as this system has them.
fn now() -> Moment {
    Moment {
        running: running_clock(),
        awake: awake_clock(),
        wall: SystemTime::now(),
    }
}

#[cfg(unix)]
fn running_clock() -> Duration {
    #[cfg(target_os = "linux")]
    return read_clock(libc::CLOCK_BOOTTIME);
    #[cfg(not(target_os = "linux"))]
    return awake_clock();
}

/// Stops while Linux sleeps.
#[cfg(unix)]
fn awake_clock() -> Duration {
    read_clock(libc::CLOCK_MONOTONIC)
}

#[cfg(unix)]
fn read_clock(clock: libc::clockid_t) -> Duration {
    let mut time = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    // SAFETY: `time` is a valid timespec for the call to fill, and both clocks
    // exist on every kernel this agent runs on.
    unsafe { libc::clock_gettime(clock, &raw mut time) };
    Duration::new(time.tv_sec as u64, time.tv_nsec as u32)
}

#[cfg(windows)]
fn running_clock() -> Duration {
    // SAFETY: takes nothing, and cannot fail.
    Duration::from_millis(unsafe {
        windows_sys::Win32::System::SystemInformation::GetTickCount64()
    })
}

/// Leaves out the time Windows sleeps.
#[cfg(windows)]
fn awake_clock() -> Duration {
    let mut hundreds_of_ns = 0;
    // SAFETY: the pointer is to a number for the call to fill, which is all it
    // can fail on.
    unsafe {
        windows_sys::Win32::System::WindowsProgramming::QueryUnbiasedInterruptTime(
            &raw mut hundreds_of_ns,
        )
    };
    Duration::from_nanos(hundreds_of_ns.saturating_mul(100))
}

/// Takes to the detail what the terminal library says of a process it could not
/// launch or contain: a stage, an OS error number and nothing else.
#[cfg(windows)]
pub(crate) struct LaunchLines;

#[cfg(windows)]
impl<S: tracing::Subscriber> tracing_subscriber::Layer<S> for LaunchLines {
    fn on_event(
        &self,
        event: &tracing::Event<'_>,
        _context: tracing_subscriber::layer::Context<'_, S>,
    ) {
        #[derive(Default)]
        struct Known(Fields);
        impl tracing::field::Visit for Known {
            fn record_debug(&mut self, _: &tracing::field::Field, _: &dyn std::fmt::Debug) {}
            fn record_i64(&mut self, field: &tracing::field::Field, value: i64) {
                if field.name() == "os_error" {
                    self.0.push(("os_error", Value(Admitted::Number(value))));
                }
            }
            fn record_str(&mut self, field: &tracing::field::Field, value: &str) {
                if field.name() == "stage" {
                    let stage = value.chars().take(NAME_CHARS).collect();
                    self.0.push(("stage", Value(Admitted::Text(stage))));
                }
            }
        }
        let Some(detail) = recording() else { return };
        let mut known = Known::default();
        event.record(&mut known);
        let (level, message) = if *event.metadata().level() <= tracing::Level::WARN {
            (Level::Warn, "terminal process launch failed")
        } else {
            (Level::Debug, "terminal process has no job of its own")
        };
        detail.note(level, message, known.0);
    }
}

/// The level `owner`'s wish is at, by itself.
#[cfg(test)]
pub(crate) fn wish_of(owner: &OwnerId) -> Option<Level> {
    let detail = DETAIL.get()?;
    detail.with(|core, _| core.wishes.get(owner).map(|wish| wish.level))
}

/// How many messages called `name` are counted as read from `connection`, and
/// not written yet.
#[cfg(test)]
pub(crate) fn counted_from(connection: u64, name: &str) -> u64 {
    let detail = DETAIL.get().expect("a recorder");
    detail.with(|core, _| {
        let counts = core.counts.iter().filter(|(key, _)| {
            key.connection == connection && matches!(key.way, Way::Received) && key.name == name
        });
        counts.map(|(_, count)| count.messages).sum()
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::framing::encode_frame;
    use crate::protocol::{AgentToHub, RemainingMs};

    const TERMINAL: &str = "01KXAMPE00000000000000TERM";
    const DAY: Duration = Duration::from_secs(24 * 3600);

    /// `seconds` after the start on the running clocks, and as many after
    /// 2026-12-23T04:26:40Z on the wall clock, which was then moved by `moved`.
    fn at(seconds: f64, moved: i64) -> Moment {
        let running = Duration::from_secs_f64(seconds);
        let wall = SystemTime::UNIX_EPOCH + Duration::from_secs(1_798_000_000) + running;
        Moment {
            running,
            awake: running,
            wall: if moved < 0 {
                wall - Duration::from_secs(moved.unsigned_abs())
            } else {
                wall + Duration::from_secs(moved.unsigned_abs())
            },
        }
    }

    /// [`at`], after a sleep of `slept` seconds.
    fn woken(seconds: f64, slept: f64) -> Moment {
        Moment {
            awake: Duration::from_secs_f64(seconds - slept),
            ..at(seconds, 0)
        }
    }

    fn debug(seconds: u64) -> LogDetail {
        LogDetail::Debug {
            remaining_ms: RemainingMs::try_from(seconds * 1000).unwrap(),
        }
    }

    fn trace(seconds: u64) -> LogDetail {
        LogDetail::Trace {
            remaining_ms: RemainingMs::try_from(seconds * 1000).unwrap(),
        }
    }

    fn hub(name: &str) -> OwnerId {
        OwnerId::from_hub_key(name)
    }

    fn output(bytes: usize) -> Message {
        Message::given(
            &encode_frame(&AgentToHub::Output {
                channel_id: TERMINAL.into(),
                seq: 1,
                ts: String::new(),
                data: vec![b'x'; bytes],
            })
            .unwrap(),
        )
    }

    fn key() -> Message {
        Message::read(&HubToAgent::Input {
            channel_id: TERMINAL.into(),
            data: b"k".to_vec(),
        })
    }

    impl Core {
        /// Settle, act, and give the lines made: their message, type, count,
        /// bytes, and the second after the start they are timed at.
        fn step(&mut self, now: Moment, act: impl FnOnce(&mut Self, Moment)) -> Vec<String> {
            self.settle(now);
            act(self, now);
            self.taken()
        }

        fn taken(&mut self) -> Vec<String> {
            let lines = std::mem::take(&mut self.lines);
            lines
                .iter()
                .map(|line| {
                    let of = |name| {
                        let field = line.fields.iter().find(|(field, _)| *field == name);
                        field.map(|(_, value)| match &value.0 {
                            Admitted::Number(number) => format!(" {number}"),
                            Admitted::Word(word) => format!(" {word}"),
                            other => format!(" {other:?}"),
                        })
                    };
                    let fields: Vec<String> = ["type", "count", "bytes"]
                        .into_iter()
                        .filter_map(of)
                        .collect();
                    let since = line
                        .at
                        .duration_since(at(0.0, 0).wall)
                        .map_or(-1.0, |since| since.as_secs_f64());
                    format!("{since} {}{}", line.message, fields.concat())
                })
                .collect()
        }
    }

    /// A core recording at `debug` for `seconds`, its first line read.
    fn recording_for(seconds: u64) -> Core {
        let mut core = Core::default();
        let lines = core.step(at(0.0, 0), |core, now| {
            core.wish(&hub("a"), debug(seconds), now);
        });
        assert_eq!(lines, ["0 detailed logging started"]);
        core
    }

    /// The first thing to come after a wake finds the end, before the clock
    /// thread does.
    #[test]
    fn a_sleep_past_the_end_leaves_no_line_after_it() {
        let mut core = recording_for(60);
        assert!(core
            .step(at(55.0, 0), |core, now| core.message(
                Way::Sent,
                1,
                output(5),
                now
            ))
            .is_empty());
        // Asleep from 56 s to 700 s.
        let lines = core.step(woken(700.0, 644.0), |core, now| {
            core.message(Way::Sent, 1, output(5), now);
            core.line(now, Level::Error, "after", Vec::new());
        });
        assert_eq!(lines, [""; 0]);
        assert_eq!(core.level(), None);
        assert!(core.ended && core.counts.is_empty());

        // Turned on again at the wake: from zero.
        let lines = core.step(woken(701.0, 644.0), |core, now| {
            core.wish(&hub("a"), debug(60), now);
            core.message(Way::Sent, 1, output(7), now);
            core.wish(&hub("a"), LogDetail::Off {}, now);
        });
        assert_eq!(
            lines,
            [
                "701 detailed logging started",
                "701 messages sent OUTPUT 1 7"
            ]
        );
    }

    /// However soon after the end the computer wakes.
    #[test]
    fn a_wake_just_past_the_end_drops_the_counts_too() {
        let mut core = recording_for(60);
        core.step(at(55.0, 0), |core, now| {
            core.message(Way::Sent, 1, output(5), now);
        });
        assert_eq!(core.step(woken(60.2, 5.0), |_, _| ()), [""; 0]);
        assert_eq!(core.level(), None);
    }

    /// A busy computer is not a sleeping one, nor is one that slept before.
    #[test]
    fn an_end_noticed_late_still_writes_the_counts() {
        let mut core = recording_for(60);
        core.step(woken(55.0, 40.0), |core, now| {
            core.message(Way::Sent, 1, output(5), now);
        });
        let lines = core.step(woken(75.0, 40.0), |_, _| ());
        assert_eq!(lines, ["60 messages sent OUTPUT 1 5"]);
    }

    /// Awake at its end, a recording writes its counts as of that end.
    #[test]
    fn the_last_counts_are_timed_no_later_than_the_end() {
        let mut core = recording_for(60);
        core.step(at(55.0, 0), |core, now| {
            core.message(Way::Sent, 1, output(5), now);
        });
        let lines = core.step(at(60.5, 0), |core, now| {
            core.message(Way::Sent, 1, output(5), now);
        });
        assert_eq!(lines, ["60 messages sent OUTPUT 1 5"]);
    }

    #[test]
    fn setting_the_time_moves_no_end() {
        for moved in [-3 * 86_400, 3 * 86_400] {
            let mut core = recording_for(60);
            core.settle(at(59.9, moved));
            assert_eq!(core.level(), Some(Level::Debug), "{moved}");
            core.settle(at(60.0, moved));
            assert_eq!(core.level(), None, "{moved}");
        }
    }

    #[test]
    fn a_renewal_moves_the_end_either_way() {
        let mut core = recording_for(3);
        core.step(at(2.0, 0), |core, now| core.wish(&hub("a"), debug(3), now));
        core.settle(at(4.9, 0));
        assert_eq!(core.level(), Some(Level::Debug));
        assert_eq!(core.next_due(), Some(Duration::from_secs(5)));
        core.step(at(4.9, 0), |core, now| {
            core.wish(&hub("a"), debug(1), now);
        });
        core.settle(at(5.9, 0));
        assert_eq!(core.level(), None);
    }

    /// Between debug and trace, a count goes on to its own 10 seconds.
    #[test]
    fn a_level_change_leaves_the_counts_alone() {
        // By an off of the most detailed wish.
        let mut core = recording_for(86_400);
        let lines = core.step(at(1.0, 0), |core, now| {
            core.wish(&hub("b"), trace(60), now);
            core.message(Way::Sent, 1, output(5), now);
        });
        assert_eq!(lines, [""; 0]);
        let lines = core.step(at(3.0, 0), |core, now| {
            core.wish(&hub("b"), LogDetail::Off {}, now);
            core.message(Way::Sent, 1, output(5), now);
        });
        assert_eq!(lines, [""; 0]);
        assert_eq!(
            core.step(at(11.0, 0), |_, _| ()),
            ["11 messages sent OUTPUT 2 10"]
        );

        // By the end of one.
        let mut core = recording_for(86_400);
        core.step(at(1.0, 0), |core, now| {
            core.message(Way::Sent, 1, output(5), now);
        });
        let lines = core.step(at(3.0, 0), |core, now| {
            core.wish(&hub("b"), trace(5), now);
            core.message(Way::Sent, 1, output(5), now);
        });
        assert_eq!(lines, [""; 0]);
        // B's trace ends by itself at 8 s.
        assert_eq!(core.step(at(10.9, 0), |_, _| ()), [""; 0]);
        assert_eq!(core.level(), Some(Level::Debug));
        assert_eq!(core.next_due(), Some(Duration::from_secs(11)));
        assert_eq!(
            core.step(at(11.0, 0), |_, _| ()),
            ["11 messages sent OUTPUT 2 10"]
        );
        assert_eq!(core.next_due(), Some(DAY));
    }

    #[test]
    fn typing_is_told_once_in_ten_seconds_even_turned_off_between() {
        let mut core = recording_for(3600);
        let type_a_key = |core: &mut Core, now: Moment| core.message(Way::Received, 1, key(), now);
        assert_eq!(
            core.step(at(1.0, 0), type_a_key),
            ["1 message received INPUT"]
        );
        assert_eq!(core.step(at(2.0, 0), type_a_key), [""; 0]);
        // Nothing for it at an end.
        assert_eq!(
            core.step(at(3.0, 0), |core, now| core.wish(
                &hub("a"),
                LogDetail::Off {},
                now
            )),
            [""; 0]
        );
        core.step(at(4.0, 0), |core, now| core.wish(&hub("a"), debug(60), now));
        assert_eq!(core.step(at(10.9, 0), type_a_key), [""; 0]);
        assert_eq!(
            core.step(at(11.0, 0), type_a_key),
            ["11 message received INPUT"]
        );
    }

    /// A terminal that takes no more input, then is gone, while keys for it are
    /// still on their way.
    #[test]
    fn refused_typing_is_told_once_whatever_refuses_it() {
        let mut core = recording_for(60);
        let lines = core.step(at(1.0, 0), |core, now| {
            core.refused(now, TYPING, "INPUT_DROPPED", TERMINAL, "input refused");
            core.refused(now, TYPING, "CHANNEL_NOT_FOUND", TERMINAL, "message sent");
        });
        assert_eq!(lines, ["1 input refused ERROR"]);
    }

    #[test]
    fn an_off_alone_starts_no_thread() {
        let detail = Detail::new(Box::new(|| at(1.0, 0)), Box::new(NoFolder));
        let (owner, connection) = (hub("a"), ConnectionRef::stdio());
        detail.wish(&owner, &connection, LogDetail::Off {});
        assert!(lock(&detail.sink).is_some());
        detail.wish(&owner, &connection, debug(60));
        assert!(lock(&detail.sink).is_none());
    }

    /// The end of one terminal writes its counts, and no other's.
    #[test]
    fn a_terminal_that_ends_writes_its_own_counts() {
        const OTHER_TERMINAL: &str = "01KXAMPE00000000000000NEXT";
        let mut core = recording_for(60);
        let lines = core.step(at(1.0, 0), |core, now| {
            core.message(Way::Sent, 1, output(5), now);
            let mut other = output(7);
            other.channel_id = Some(OTHER_TERMINAL.into());
            core.message(Way::Sent, 1, other, now);
            let listed = HubToAgent::Destroy {
                channel_id: TERMINAL.into(),
            };
            core.message(Way::Received, 1, Message::read(&listed), now);
        });
        assert_eq!(lines, ["1 message received DESTROY"]);
        let exit = encode_frame(&AgentToHub::ChannelExit {
            channel_id: TERMINAL.into(),
            exit_code: 0,
            signal: None,
            screen: None,
        })
        .unwrap();
        let lines = core.step(at(2.0, 0), |core, now| {
            core.message(Way::Sent, 1, Message::given(&exit), now);
        });
        assert_eq!(
            lines,
            ["2 message sent CHANNEL_EXIT", "2 messages sent OUTPUT 1 5"]
        );
    }

    /// Terminals whose ids are not shown are still two terminals.
    #[test]
    fn terminals_of_unknown_ids_are_not_one() {
        let of = |channel: &str, message: Message| Message {
            channel_id: Some(channel.into()),
            ..message
        };
        let mut core = recording_for(60);
        let lines = core.step(at(1.0, 0), |core, now| {
            for channel in ["one", "two"] {
                core.message(Way::Received, 1, of(channel, key()), now);
            }
            core.message(Way::Sent, 1, of("one", output(5)), now);
            core.message(Way::Sent, 1, of("two", output(7)), now);
        });
        assert_eq!(lines, ["1 message received INPUT"; 2]);
        core.settle(at(2.0, 0));
        core.write_counts(at(2.0, 0), |key, _| key.channel.as_deref() == Some("one"));
        for (_, value) in core.lines.iter().flat_map(|line| &line.fields) {
            assert!(!format!("{:?}", value.0).contains("one"));
        }
        assert_eq!(core.taken(), ["2 messages sent OUTPUT 1 5"]);
    }

    /// The writer has something left to do from the moment a line waits, so
    /// that a write that never returns is looked for.
    #[test]
    fn a_line_not_taken_yet_is_work_left() {
        let queue = Queue::default();
        assert!(!queue.is_busy());
        assert!(queue.push(Item::Line(b"line".to_vec())));
        assert!(queue.is_busy());
        assert_eq!(queue.writing(), None);
        queue.take();
        assert!(queue.is_busy());
        assert_eq!(queue.writing(), Some(1));
    }

    /// Turned on and off while a write does not return, recording leaves no
    /// more behind each time.
    #[test]
    fn ends_waiting_for_the_writer_do_not_pile_up() {
        let queue = Queue::default();
        queue.push(Item::Line(b"line".to_vec()));
        for _ in 0..1_000 {
            queue.push(Item::Close);
        }
        assert_eq!(lock(&queue.waiting).items.len(), 2);
    }

    #[test]
    fn only_a_ulid_is_shown_as_an_id() {
        for shown in [TERMINAL, "01kxampe00000000000000term"] {
            assert_eq!(known_id(shown), shown);
        }
        for hidden in [
            "",
            "01KXAMPE00000000000000TER",
            "01KXAMPE00000000000000TERMS",
            "81KXAMPE00000000000000TERM",
            "01KXAMPE00000000000000TERU",
            "01KXAMPE00000000000000-ERM",
        ] {
            assert_eq!(known_id(hidden), "other", "{hidden}");
        }
    }

    /// What waits for a disk is bounded, and gives its room back once written.
    #[test]
    fn lines_past_the_queue_are_lost_and_it_is_said_once() {
        // No writer: a disk that takes nothing.
        let detail = Detail::new(Box::new(|| at(1.0, 0)), Box::new(NoFolder));
        detail.with(|core, now| core.wish(&hub("a"), debug(60), now));
        let waiting = || lock(&detail.queue.waiting).bytes;
        let mut before = 0;
        while waiting() > before {
            assert!(!lock(&detail.core).loss_said);
            before = waiting();
            assert!(before <= 1_048_576, "{before}");
            detail.note(Level::Debug, "filling", Vec::new());
        }
        assert!((1_048_376..=1_048_576).contains(&before), "{before}");
        assert!(lock(&detail.core).loss_said);
        // By the clock thread, not by the one that had the line.
        assert!(lock(&detail.core).loss_to_say);

        for _ in 0..10 {
            assert!(matches!(detail.queue.take(), Item::Line(_)));
        }
        assert!(waiting() < before);
        let room = waiting();
        detail.note(Level::Debug, "room again", Vec::new());
        assert!(waiting() > room);
    }

    /// Whichever system's separators a path has, whatever system this is.
    #[test]
    fn hello_shows_the_file_names_of_its_shells() {
        let frame = encode_frame(&AgentToHub::Hello {
            version: 1,
            agent_version: "marker".into(),
            capabilities: Vec::new(),
            available_shells: Some(vec![
                r"C:\Users\marker\pwsh.exe".into(),
                "/home/marker/bin/fish".into(),
            ]),
            default_shell: Some(r"C:\Users\marker\pwsh.exe".into()),
            logs_dir: Some("/home/marker/logs".into()),
        })
        .unwrap();
        let line = Line {
            at: at(0.0, 0).wall,
            level: Level::Debug,
            message: "message sent",
            fields: Message::given(&frame).fields,
        };
        let json = String::from_utf8(line.to_json()).unwrap();
        assert!(json.contains(r#""shells":["pwsh.exe","fish"]"#), "{json}");
        assert!(!json.contains("marker"), "{json}");
    }

    /// Text from the other side reaches a line as a known word or not at all.
    #[test]
    fn what_a_peer_wrote_is_never_quoted() {
        let mut core = recording_for(60);
        core.step(at(1.0, 0), |core, now| {
            let error = |code: &str| HubToAgent::Error {
                code: code.into(),
                message: "marker".into(),
                channel_id: Some("marker".into()),
            };
            core.message(Way::Received, 1, Message::read(&error("marker")), now);
            core.message(Way::Received, 1, Message::read(&error("NOT_FOUND")), now);
            let spawn = HubToAgent::Destroy {
                channel_id: "../marker".into(),
            };
            core.message(Way::Received, 1, Message::read(&spawn), now);
            let fields: Vec<String> = core
                .lines
                .iter()
                .map(|line| String::from_utf8(line.to_json()).unwrap())
                .collect();
            assert_eq!(fields.len(), 3);
            assert!(fields.iter().all(|line| !line.contains("marker")));
            assert!(fields[0].contains(r#""code":"other""#), "{}", fields[0]);
            assert!(fields[1].contains(r#""code":"NOT_FOUND""#), "{}", fields[1]);
        });
    }
}
