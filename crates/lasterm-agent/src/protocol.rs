use serde::{Deserialize, Serialize};

/// All messages sent FROM the agent TO the hub.
#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AgentToHub {
    #[serde(rename = "HELLO")]
    Hello {
        version: u32,
        agent_version: String,
        capabilities: Vec<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        available_shells: Option<Vec<String>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        default_shell: Option<String>,
        /// The folder of this agent's log files, detailed ones included
        /// (#1339). Absent when it cannot be told.
        #[serde(skip_serializing_if = "Option::is_none")]
        logs_dir: Option<String>,
    },
    #[serde(rename = "SPAWN_OK")]
    SpawnOk {
        request_id: String,
        channel_id: String,
    },
    #[serde(rename = "SPAWN_ERR")]
    SpawnErr {
        request_id: String,
        code: String,
        message: String,
    },
    #[serde(rename = "OUTPUT")]
    Output {
        channel_id: String,
        seq: u64,
        ts: String,
        #[serde(with = "serde_bytes")]
        data: Vec<u8>,
    },
    #[serde(rename = "SNAPSHOT_RES")]
    SnapshotRes {
        channel_id: String,
        snapshot: SnapshotData,
        last_seq: u64,
    },
    #[serde(rename = "ATTACH_OK")]
    AttachOk {
        channel_id: String,
        /// The ATTACH's, echoed; absent when it had none (#767).
        #[serde(skip_serializing_if = "Option::is_none")]
        request_id: Option<String>,
        snapshot: SnapshotData,
        last_seq: u64,
    },
    #[serde(rename = "CHANNEL_EXIT")]
    ChannelExit {
        channel_id: String,
        exit_code: i32,
        #[serde(skip_serializing_if = "Option::is_none")]
        signal: Option<String>,
        /// The terminal's final screen, when its program ended by itself
        /// (#933). Absent for a terminal the hub destroyed, and for a screen
        /// too large to carry.
        #[serde(skip_serializing_if = "Option::is_none")]
        screen: Option<SnapshotData>,
    },
    #[serde(rename = "HEARTBEAT_ACK")]
    HeartbeatAck { ts: String },
    #[serde(rename = "TITLE_CHANGE")]
    TitleChange {
        channel_id: String,
        title: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        display_title: Option<String>,
    },
    #[serde(rename = "PROCESS_TITLE")]
    ProcessTitle {
        channel_id: String,
        title: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        display_title: Option<String>,
    },
    /// A terminal's working directory as it is now (`cwd`, #834): sent when
    /// it changes, and in answer to CWD_QUERY. The directory is user content:
    /// never logged, on either side.
    #[serde(rename = "CWD_CHANGE")]
    CwdChange {
        channel_id: String,
        /// Null when unknown: always on the wire.
        cwd: Option<String>,
        source: crate::cwd::CwdSource,
        #[serde(skip_serializing_if = "Option::is_none")]
        at_prompt: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        foreground: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        other_host: Option<String>,
    },
    #[serde(rename = "BELL")]
    Bell { channel_id: String },
    #[serde(rename = "NOTIFICATION")]
    Notification { channel_id: String, message: String },
    #[serde(rename = "AGENT_CHANNEL_STATE")]
    AgentChannelState {
        channel_id: String,
        title: String,
        pid: u32,
        alive: bool,
    },
    /// Ends the list of the connection owner's channels.
    #[serde(rename = "CHANNEL_STATE_END")]
    ChannelStateEnd {
        /// How many channels other hubs hold on this agent (#127). The hub may
        /// show it; it must not act on those channels.
        other_owner_channels: u32,
    },
    /// The terminal took chunk `seq` of paste `paste_id`; for a bracketed
    /// paste's last chunk, its end marker too (`paste-stream`, #1014).
    #[serde(rename = "PASTE_ACK")]
    PasteAck {
        channel_id: String,
        paste_id: u32,
        seq: u32,
    },
    /// Paste `paste_id` ended before its end (`reason`), after `written` of
    /// its data bytes reached the terminal; or it was never open (`unknown`).
    #[serde(rename = "PASTE_CLOSED")]
    PasteClosed {
        channel_id: String,
        paste_id: u32,
        reason: String,
        written: u64,
    },
    #[serde(rename = "ERROR")]
    Error {
        code: String,
        message: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        channel_id: Option<String>,
        /// With `OTHER_HUBS_HOLD_CHANNELS` only: how many channels other hubs
        /// hold. Absent from every other ERROR, which stays as it was on the wire.
        #[serde(skip_serializing_if = "Option::is_none")]
        other_owner_channels: Option<u32>,
        /// On the ERROR that answers an ATTACH only: that ATTACH's request id,
        /// so that the hub tells it from an ERROR about the same channel for
        /// another reason, an INPUT's (#767). Absent from every other ERROR.
        #[serde(skip_serializing_if = "Option::is_none")]
        request_id: Option<String>,
    },
    /// A daemon took a STOP and is shutting down: no new terminal starts from
    /// here, and the connection ends once its terminals are torn down
    /// (`stop-accepted`, #700). A hub counts that end as the stop only after
    /// this frame; without it, a close may be a lost link.
    #[serde(rename = "STOP_ACCEPTED")]
    StopAccepted {},
    #[serde(rename = "LOG")]
    Log {
        channel_id: String,
        level: String,
        msg: String,
    },
    /// The answer to ENV_QUERY (`env-modes`, #576): the variables a terminal
    /// would start with in that mode, before the profile changes anything.
    /// The values can be secrets: this frame is never logged, on either side.
    #[serde(rename = "ENV")]
    Env {
        request_id: String,
        env: std::collections::HashMap<String, String>,
        /// The OS the agent runs on, so a reader knows how its names compare.
        os: String,
    },
    /// Entries answering FILES_LIST, a batch at a time, or the one entry
    /// answering FILES_STAT (#1201). The last frame says `done`. Names,
    /// owners and groups are user content: never logged, on either side.
    #[serde(rename = "FILES_ENTRIES")]
    FilesEntries {
        request_id: String,
        entries: Vec<crate::files::FileEntry>,
        done: bool,
    },
    /// Why FILES_LIST or FILES_STAT failed: before any FILES_ENTRIES, or in
    /// place of the last one when the folder's read failed midway.
    #[serde(rename = "FILES_ERR")]
    FilesErr {
        request_id: String,
        code: String,
        message: String,
    },
}

/// All messages sent FROM the hub TO the agent.
///
/// SPAWN is by far the largest variant. A message is decoded, dispatched and
/// dropped one at a time, never stored in bulk, so boxing it would buy nothing.
#[allow(clippy::large_enum_variant)]
#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum HubToAgent {
    /// AUTH handshake: the first message a daemon reads, after its HELLO. When
    /// the agent has a token configured in auth.json, a mismatched one refuses
    /// the connection. `hub_key` names the hub, and so the owner of every
    /// channel the connection spawns (#127). A connection that opens with
    /// anything else, or with an AUTH without a key, is refused.
    #[serde(rename = "AUTH")]
    Auth { token: String, hub_key: String },
    #[serde(rename = "SPAWN")]
    Spawn {
        request_id: String,
        #[serde(default)]
        channel_id: Option<String>,
        #[serde(default)]
        shell: Option<String>,
        #[serde(default)]
        args: Option<Vec<String>>,
        #[serde(default)]
        cwd: Option<String>,
        #[serde(default)]
        env: Option<std::collections::HashMap<String, String>>,
        cols: u16,
        rows: u16,
        #[serde(default)]
        direct_process: Option<bool>,
        #[serde(default)]
        elevated: Option<bool>,
        /// SECURITY NOTE: This arrives as plain String from serde deserialization.
        /// The handler MUST immediately wrap it in `Zeroizing<String>` and clear
        /// the original. A custom Deserialize impl for Zeroizing<String> would
        /// require a serde wrapper — deferred as non-critical since the window
        /// between deserialization and wrapping is a single function call.
        #[serde(default)]
        elevation_secret: Option<String>,
        #[serde(default)]
        elevation_method: Option<String>,
        #[serde(default)]
        custom_command: Option<String>,
        /// `inherit` or `minimal`: what the environment starts from (#576).
        /// Any other value is `inherit`.
        env_mode: String,
        /// Variables to remove from that start, before `env` is applied: what
        /// a profile set to `null`.
        #[serde(default)]
        env_unset: Option<Vec<String>>,
        /// Start the shell as a login shell. A Unix agent adds `-l` for a shell
        /// known to take it, when `args` is empty; Windows ignores it.
        #[serde(default)]
        login_shell: Option<bool>,
        /// The launch profile's `report_directory` (#839): a Windows agent
        /// starts a PowerShell whose `args` run nothing of their own with a
        /// prompt that reports its directory; anything else ignores it.
        #[serde(default)]
        report_directory: Option<bool>,
    },
    /// Ask for the variables a terminal would start with in `mode`
    /// (`env-modes`, #576). Answered with ENV.
    #[serde(rename = "ENV_QUERY")]
    EnvQuery {
        request_id: String,
        #[serde(default)]
        mode: Option<String>,
    },
    #[serde(rename = "INPUT")]
    Input {
        channel_id: String,
        #[serde(with = "serde_bytes")]
        data: Vec<u8>,
    },
    /// Chunk `seq` of paste `paste_id` (`paste-stream`, #1014): the paste's
    /// text, without markers, which the agent writes itself.
    #[serde(rename = "PASTE")]
    Paste {
        channel_id: String,
        paste_id: u32,
        seq: u32,
        #[serde(with = "serde_bytes")]
        data: Vec<u8>,
        last: bool,
    },
    #[serde(rename = "PASTE_CANCEL")]
    PasteCancel { channel_id: String, paste_id: u32 },
    #[serde(rename = "RESIZE")]
    Resize {
        channel_id: String,
        cols: u16,
        rows: u16,
    },
    #[serde(rename = "SNAPSHOT_REQ")]
    SnapshotReq { channel_id: String },
    /// `request_id` is echoed in the ATTACH_OK or the ERROR that answers it
    /// (#767). Optional: a hub older than it, sharing this daemon, sends none
    /// and is answered without one.
    #[serde(rename = "ATTACH")]
    Attach {
        channel_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        request_id: Option<String>,
    },
    #[serde(rename = "DESTROY")]
    Destroy { channel_id: String },
    /// List the folder `path`, hidden names too when `hidden` (#1201).
    /// Answered with FILES_ENTRIES, or FILES_ERR.
    #[serde(rename = "FILES_LIST")]
    FilesList {
        request_id: String,
        path: String,
        #[serde(default)]
        hidden: bool,
    },
    /// What `path` is, without following a link (#1201). Answered with one
    /// FILES_ENTRIES of one entry, or FILES_ERR.
    #[serde(rename = "FILES_STAT")]
    FilesStat { request_id: String, path: String },
    /// Ask for a terminal's working directory, read afresh (`cwd`, #834).
    /// Answered with CWD_CHANGE, or with ERROR `CHANNEL_NOT_FOUND`.
    #[serde(rename = "CWD_QUERY")]
    CwdQuery { channel_id: String },
    #[serde(rename = "HEARTBEAT")]
    Heartbeat { ts: String },
    /// Ask a daemon to stop (#127). Without `force`, it refuses while other
    /// hubs hold channels on it; otherwise it takes the path SIGTERM takes.
    #[serde(rename = "STOP")]
    Stop {
        #[serde(default)]
        force: bool,
    },
    /// What this hub wants recorded in detail (`log-detail`, #1339).
    #[serde(rename = "LOG_DETAIL")]
    LogDetail(LogDetail),
    #[serde(rename = "ERROR")]
    Error {
        code: String,
        message: String,
        #[serde(default)]
        channel_id: Option<String>,
    },
}

/// A LOG_DETAIL: a level and how long it lasts, or nothing any more. Any other
/// level, time or field is refused with the whole message.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "level", rename_all = "lowercase", deny_unknown_fields)]
pub enum LogDetail {
    Off {},
    Debug { remaining_ms: RemainingMs },
    Trace { remaining_ms: RemainingMs },
}

/// How long a LOG_DETAIL lasts: 1 ms to 24 hours.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "u64")]
pub struct RemainingMs(u64);

impl RemainingMs {
    pub fn get(self) -> u64 {
        self.0
    }
}

impl TryFrom<u64> for RemainingMs {
    type Error = &'static str;

    fn try_from(ms: u64) -> Result<Self, Self::Error> {
        match ms {
            1..=86_400_000 => Ok(Self(ms)),
            _ => Err("remaining_ms is not from 1 to 86,400,000"),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub struct SnapshotData {
    pub serialized: String,
    pub cols: u16,
    pub rows: u16,
    pub cursor_x: u16,
    pub cursor_y: u16,
    /// The program is in the alternate screen (#1012). An older agent leaves
    /// it out.
    #[serde(default)]
    pub alternate_screen: bool,
    /// The program's input modes, as escape sequences that set every one of
    /// them (#1012). An older agent leaves it out.
    #[serde(default)]
    pub input_modes: String,
}

/// Standard error codes
pub mod error_codes {
    pub const SHELL_NOT_FOUND: &str = "SHELL_NOT_FOUND";
    pub const PERMISSION_DENIED: &str = "PERMISSION_DENIED";
    pub const PTY_SPAWN_FAILED: &str = "PTY_SPAWN_FAILED";
    pub const ELEVATION_PASSWORD_REQUIRED: &str = "ELEVATION_PASSWORD_REQUIRED";
    pub const INVALID_MESSAGE: &str = "INVALID_MESSAGE";
    pub const CHANNEL_NOT_FOUND: &str = "CHANNEL_NOT_FOUND";
    pub const CHANNEL_EXISTS: &str = "CHANNEL_EXISTS";
    /// A daemon connection that did not open with an AUTH carrying a hub key,
    /// in time. The connection is closed.
    pub const AUTH_REQUIRED: &str = "AUTH_REQUIRED";
    /// The AUTH that opened a daemon connection was refused: its token does
    /// not match, or its hub key is empty. The connection is closed.
    pub const AUTH_INVALID: &str = "AUTH_INVALID";
    /// A newer connection of the same hub has replaced this one, which is
    /// ending.
    ///
    /// The daemon serves several hubs at once, one connection each, and a
    /// hub's newest connection replaces its previous one: a connection left
    /// half-open must not lock that hub out. Saying so is what lets the
    /// connection being replaced tell "I am no longer the one driving these
    /// terminals" from "these terminals stopped answering" (#127).
    pub const DISPLACED: &str = "DISPLACED";
    /// A STOP without `force` was refused: other hubs hold channels on this
    /// agent, and stopping it would end them (#127).
    pub const OTHER_HUBS_HOLD_CHANNELS: &str = "OTHER_HUBS_HOLD_CHANNELS";
    /// An INPUT was dropped: its terminal takes no input, and the input
    /// queued for it is at its bound. Every INPUT to that channel is dropped
    /// until the terminal has taken what is queued; this is said once, for
    /// the first, with the channel's id (#740).
    pub const INPUT_DROPPED: &str = "INPUT_DROPPED";
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Verify that AgentToHub::Log serializes with snake_case field names
    /// and the "LOG" rename in MessagePack named format.
    #[test]
    fn log_variant_serializes_snake_case() {
        let msg = AgentToHub::Log {
            channel_id: "ch_01".to_string(),
            level: "debug".to_string(),
            msg: "PTY closed".to_string(),
        };

        let bytes = rmp_serde::to_vec_named(&msg).expect("serialization must succeed");
        // rmp_serde encodes externally-tagged enums as a flat map:
        // { "type": "VARIANT_NAME", ...fields }
        let decoded: serde_json::Value =
            rmp_serde::from_slice(&bytes).expect("must decode via serde_json::Value");

        assert!(decoded.is_object(), "top-level must be a map/object");
        assert_eq!(decoded["type"], "LOG", "serde rename must produce LOG");
        assert_eq!(decoded["channel_id"], "ch_01", "channel_id snake_case");
        assert_eq!(decoded["level"], "debug", "level field present");
        assert_eq!(decoded["msg"], "PTY closed", "msg field present");

        // Confirm no camelCase leakage
        assert!(
            decoded.get("channelId").is_none(),
            "must not have camelCase channelId"
        );
    }

    /// Verify that all AgentToHub variants that are used by send_frame
    /// round-trip through msgpack without error.
    #[test]
    fn log_variant_error_level_serializes() {
        let msg = AgentToHub::Log {
            channel_id: "ch_02".to_string(),
            level: "error".to_string(),
            msg: "spawn failed: no such file".to_string(),
        };
        let bytes = rmp_serde::to_vec_named(&msg).expect("serialization must succeed");

        // rmp_serde encodes as a flat map: { "type": "LOG", ...fields }
        let decoded: serde_json::Value =
            rmp_serde::from_slice(&bytes).expect("must decode via serde_json::Value");

        assert_eq!(decoded["type"], "LOG");
        assert_eq!(decoded["channel_id"], "ch_02");
        assert_eq!(decoded["level"], "error");
        assert_eq!(decoded["msg"], "spawn failed: no such file");
    }

    fn decode_hub_frame(value: serde_json::Value) -> Result<HubToAgent, rmp_serde::decode::Error> {
        let bytes = rmp_serde::to_vec_named(&value).expect("encode a hub frame");
        rmp_serde::from_slice(&bytes)
    }

    fn hub_frame(value: serde_json::Value) -> HubToAgent {
        decode_hub_frame(value).expect("decode a hub frame")
    }

    /// Every hub sends its key in AUTH (#127), with the token or an empty one.
    /// An AUTH without a key does not decode.
    #[test]
    fn auth_reads_the_token_and_the_hub_key_and_requires_the_key() {
        match hub_frame(serde_json::json!({ "type": "AUTH", "token": "t", "hub_key": "k" })) {
            HubToAgent::Auth { token, hub_key } => {
                assert_eq!(token, "t");
                assert_eq!(hub_key, "k");
            }
            other => panic!("expected AUTH, got {other:?}"),
        }
        match hub_frame(serde_json::json!({ "type": "AUTH", "token": "", "hub_key": "k" })) {
            HubToAgent::Auth { token, hub_key } => {
                assert_eq!(token, "");
                assert_eq!(hub_key, "k");
            }
            other => panic!("expected AUTH, got {other:?}"),
        }
        let error = decode_hub_frame(serde_json::json!({ "type": "AUTH", "token": "t" }))
            .expect_err("an AUTH without a hub key must not decode");
        assert!(error.to_string().contains("hub_key"), "{error}");
    }

    /// A hub names its ATTACH so that the answer can say which it is (#767);
    /// one older than that names none, and still decodes.
    #[test]
    fn attach_reads_its_request_id_when_there_is_one() {
        match hub_frame(serde_json::json!({
            "type": "ATTACH", "channel_id": "ch-1", "request_id": "r-1",
        })) {
            HubToAgent::Attach {
                channel_id,
                request_id,
            } => {
                assert_eq!(channel_id, "ch-1");
                assert_eq!(request_id.as_deref(), Some("r-1"));
            }
            other => panic!("expected ATTACH, got {other:?}"),
        }
        match hub_frame(serde_json::json!({ "type": "ATTACH", "channel_id": "ch-1" })) {
            HubToAgent::Attach { request_id, .. } => assert_eq!(request_id, None),
            other => panic!("expected ATTACH, got {other:?}"),
        }
    }

    #[test]
    fn stop_reads_its_force_flag() {
        assert!(matches!(
            hub_frame(serde_json::json!({ "type": "STOP", "force": true })),
            HubToAgent::Stop { force: true }
        ));
        assert!(matches!(
            hub_frame(serde_json::json!({ "type": "STOP", "force": false })),
            HubToAgent::Stop { force: false }
        ));
    }

    /// Mutation: a time cut to its range, or a field not known ignored.
    #[test]
    fn a_log_detail_is_a_level_and_its_time_and_nothing_else() {
        let decode = |fields: serde_json::Value| {
            let mut message = fields;
            message["type"] = "LOG_DETAIL".into();
            let bytes = rmp_serde::to_vec_named(&message).unwrap();
            match rmp_serde::from_slice(&bytes) {
                Ok(HubToAgent::LogDetail(wish)) => Some(wish),
                Ok(other) => panic!("{other:?}"),
                Err(_) => None,
            }
        };
        assert_eq!(
            decode(serde_json::json!({ "level": "off" })),
            Some(LogDetail::Off {})
        );
        assert_eq!(
            decode(serde_json::json!({ "level": "debug", "remaining_ms": 1 })),
            Some(LogDetail::Debug {
                remaining_ms: RemainingMs(1)
            })
        );
        assert_eq!(
            decode(serde_json::json!({ "level": "trace", "remaining_ms": 86_400_000 })),
            Some(LogDetail::Trace {
                remaining_ms: RemainingMs(86_400_000)
            })
        );
        for refused in [
            serde_json::json!({}),
            serde_json::json!({ "level": "info", "remaining_ms": 1 }),
            serde_json::json!({ "level": "debug" }),
            serde_json::json!({ "level": "debug", "remaining_ms": 0 }),
            serde_json::json!({ "level": "debug", "remaining_ms": -1 }),
            serde_json::json!({ "level": "debug", "remaining_ms": 86_400_001 }),
            serde_json::json!({ "level": "debug", "remaining_ms": 1.5 }),
            serde_json::json!({ "level": "debug", "remaining_ms": "1" }),
            serde_json::json!({ "level": "off", "remaining_ms": 1 }),
            serde_json::json!({ "level": "off", "extra": 1 }),
            serde_json::json!({ "level": "debug", "remaining_ms": 1, "extra": 1 }),
        ] {
            assert_eq!(decode(refused.clone()), None, "{refused}");
        }
    }

    /// The count is a field the hub reads first, on the refusal only. Every
    /// other ERROR is the bytes it was before the field existed.
    #[test]
    fn only_the_stop_refusal_carries_a_count_of_other_hubs_channels() {
        let ordinary = rmp_serde::to_vec_named(&AgentToHub::Error {
            code: error_codes::CHANNEL_NOT_FOUND.into(),
            message: "channel ch-1 not found".into(),
            channel_id: Some("ch-1".into()),
            other_owner_channels: None,
            request_id: None,
        })
        .unwrap();
        // The map an ERROR was before this field, key for key, in order.
        let field = |key: &str, value: &str| {
            (
                rmpv::Value::String(key.into()),
                rmpv::Value::String(value.into()),
            )
        };
        let before = rmp_serde::to_vec_named(&rmpv::Value::Map(vec![
            field("type", "ERROR"),
            field("code", "CHANNEL_NOT_FOUND"),
            field("message", "channel ch-1 not found"),
            field("channel_id", "ch-1"),
        ]))
        .unwrap();
        assert_eq!(
            ordinary, before,
            "an ordinary ERROR must not change on the wire"
        );

        let refusal = rmp_serde::to_vec_named(&AgentToHub::Error {
            code: error_codes::OTHER_HUBS_HOLD_CHANNELS.into(),
            message: "2 terminals on this agent belong to other hubs".into(),
            channel_id: None,
            other_owner_channels: Some(2),
            request_id: None,
        })
        .unwrap();
        let decoded: serde_json::Value = rmp_serde::from_slice(&refusal).unwrap();
        assert_eq!(decoded["code"], "OTHER_HUBS_HOLD_CHANNELS");
        assert_eq!(decoded["other_owner_channels"], 2);
        assert!(decoded.get("channel_id").is_none());
    }

    #[test]
    fn spawn_reads_the_environment_fields_and_requires_the_mode() {
        match hub_frame(serde_json::json!({
            "type": "SPAWN", "request_id": "r", "cols": 80, "rows": 24,
            "env_mode": "minimal", "env_unset": ["NO_COLOR", "PAGER"], "login_shell": true,
        })) {
            HubToAgent::Spawn {
                env_mode,
                env_unset,
                login_shell,
                ..
            } => {
                assert_eq!(env_mode, "minimal");
                assert_eq!(env_unset, Some(vec!["NO_COLOR".into(), "PAGER".into()]));
                assert_eq!(login_shell, Some(true));
            }
            other => panic!("expected SPAWN, got {other:?}"),
        }
        // The hub leaves out an empty `env_unset` and a `login_shell` that is
        // false, never the mode.
        match hub_frame(serde_json::json!({
            "type": "SPAWN", "request_id": "r", "cols": 80, "rows": 24, "env_mode": "inherit",
        })) {
            HubToAgent::Spawn {
                env_mode,
                env_unset,
                login_shell,
                ..
            } => {
                assert_eq!(env_mode, "inherit");
                assert_eq!(env_unset, None);
                assert_eq!(login_shell, None);
            }
            other => panic!("expected SPAWN, got {other:?}"),
        }
        let error = decode_hub_frame(
            serde_json::json!({ "type": "SPAWN", "request_id": "r", "cols": 80, "rows": 24 }),
        )
        .expect_err("a SPAWN without env_mode must not decode");
        assert!(error.to_string().contains("env_mode"), "{error}");
    }

    /// A launch profile's `report_directory` (#839) arrives as SPAWN's; the hub
    /// leaves it out when it is off.
    #[test]
    fn spawn_reads_report_directory() {
        let spawn = |extra: serde_json::Value| {
            let mut frame = serde_json::json!({
                "type": "SPAWN", "request_id": "r", "cols": 80, "rows": 24, "env_mode": "inherit",
            });
            frame
                .as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            match hub_frame(frame) {
                HubToAgent::Spawn {
                    report_directory, ..
                } => report_directory,
                other => panic!("expected SPAWN, got {other:?}"),
            }
        };
        assert_eq!(
            spawn(serde_json::json!({ "report_directory": true })),
            Some(true)
        );
        assert_eq!(
            spawn(serde_json::json!({ "report_directory": false })),
            Some(false)
        );
        assert_eq!(spawn(serde_json::json!({})), None);
    }

    #[test]
    fn env_query_and_env_speak_snake_case_and_keep_names_as_they_are() {
        match hub_frame(
            serde_json::json!({ "type": "ENV_QUERY", "request_id": "q1", "mode": "inherit" }),
        ) {
            HubToAgent::EnvQuery { request_id, mode } => {
                assert_eq!(request_id, "q1");
                assert_eq!(mode.as_deref(), Some("inherit"));
            }
            other => panic!("expected ENV_QUERY, got {other:?}"),
        }

        let bytes = rmp_serde::to_vec_named(&AgentToHub::Env {
            request_id: "q1".into(),
            env: [("LC_ALL".to_string(), "C".to_string())].into(),
            os: "linux".into(),
        })
        .unwrap();
        let decoded: serde_json::Value = rmp_serde::from_slice(&bytes).unwrap();
        assert_eq!(decoded["type"], "ENV");
        assert_eq!(decoded["request_id"], "q1");
        assert_eq!(decoded["env"]["LC_ALL"], "C");
        assert_eq!(decoded["os"], "linux");
    }

    #[test]
    fn cwd_query_reads_its_channel() {
        match hub_frame(serde_json::json!({ "type": "CWD_QUERY", "channel_id": "ch-1" })) {
            HubToAgent::CwdQuery { channel_id } => assert_eq!(channel_id, "ch-1"),
            other => panic!("expected CWD_QUERY, got {other:?}"),
        }
    }

    #[test]
    fn channel_state_end_counts_other_hubs_channels() {
        let bytes = rmp_serde::to_vec_named(&AgentToHub::ChannelStateEnd {
            other_owner_channels: 3,
        })
        .unwrap();
        let decoded: serde_json::Value = rmp_serde::from_slice(&bytes).unwrap();
        assert_eq!(decoded["type"], "CHANNEL_STATE_END");
        assert_eq!(decoded["other_owner_channels"], 3);
    }
}
