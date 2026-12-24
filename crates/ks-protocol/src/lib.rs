//! KernelStudio IPC protocol, version 1.
//!
//! The Python integration and the Rust runtime talk over the runtime's
//! stdin/stdout pipes. Every message is one *frame*:
//!
//! ```text
//! +----------------+----------------+-------------------+----------------------+
//! | total_len: u32 | json_len: u32  | json (UTF-8)      | attachment (bytes)   |
//! | big-endian     | big-endian     | json_len bytes    | total_len-4-json_len |
//! +----------------+----------------+-------------------+----------------------+
//! ```
//!
//! `total_len` counts everything after the first four bytes. The JSON part is
//! a [`Message`]; the optional attachment carries raw bytes (terminal output,
//! file chunks) so binary data is never base64-encoded.
//!
//! The decoder is deliberately strict: oversized frames, inconsistent lengths,
//! invalid UTF-8/JSON, unknown message types, and malformed ids or method
//! names are all rejected with a typed error and never panic.

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Protocol version spoken by this crate. Bump on any incompatible change.
pub const PROTOCOL_VERSION: u32 = 1;

/// Largest permitted `total_len`. Chosen to fit a 4 MiB file chunk plus JSON.
pub const MAX_FRAME_LEN: usize = 8 * 1024 * 1024;

/// Largest permitted JSON part. Attachments may use the rest of the frame.
pub const MAX_JSON_LEN: usize = 2 * 1024 * 1024;

/// Upper bound on request ids, so they can't be abused as a memory sink.
pub const MAX_ID_LEN: usize = 128;

/// Upper bound on method / event names.
pub const MAX_METHOD_LEN: usize = 64;

/// Errors produced while decoding a frame. All are fatal for the stream
/// except [`FrameError::Message`], which only invalidates one frame.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FrameError {
    /// `total_len` exceeds [`MAX_FRAME_LEN`].
    TooLarge(usize),
    /// `total_len` is too small to hold the `json_len` field, or `json_len`
    /// points past the end of the frame, or exceeds [`MAX_JSON_LEN`].
    BadLength,
    /// The frame was well-formed but its JSON did not describe a valid message.
    Message(String),
}

impl std::fmt::Display for FrameError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            FrameError::TooLarge(n) => {
                write!(f, "frame of {n} bytes exceeds limit {MAX_FRAME_LEN}")
            }
            FrameError::BadLength => f.write_str("inconsistent frame length fields"),
            FrameError::Message(m) => write!(f, "invalid message: {m}"),
        }
    }
}

impl std::error::Error for FrameError {}

impl FrameError {
    /// Whether the byte stream can no longer be trusted after this error.
    pub fn is_fatal(&self) -> bool {
        !matches!(self, FrameError::Message(_))
    }
}

/// Validate the 4-byte length prefix and return `total_len`.
pub fn parse_header(header: [u8; 4]) -> Result<usize, FrameError> {
    let total = u32::from_be_bytes(header) as usize;
    if total > MAX_FRAME_LEN {
        return Err(FrameError::TooLarge(total));
    }
    if total < 4 {
        return Err(FrameError::BadLength);
    }
    Ok(total)
}

/// A decoded message together with its (possibly empty) attachment.
#[derive(Debug, Clone, PartialEq)]
pub struct Packet {
    pub msg: Message,
    pub attachment: Vec<u8>,
}

impl Packet {
    pub fn new(msg: Message) -> Self {
        Packet {
            msg,
            attachment: Vec::new(),
        }
    }

    pub fn with_attachment(msg: Message, attachment: Vec<u8>) -> Self {
        Packet { msg, attachment }
    }

    /// Parse a frame body (everything after the 4-byte length prefix).
    pub fn from_body(mut body: Vec<u8>) -> Result<Packet, FrameError> {
        if body.len() < 4 || body.len() > MAX_FRAME_LEN {
            return Err(FrameError::BadLength);
        }
        let json_len = u32::from_be_bytes([body[0], body[1], body[2], body[3]]) as usize;
        if json_len > MAX_JSON_LEN || json_len > body.len() - 4 {
            return Err(FrameError::BadLength);
        }
        let attachment = body.split_off(4 + json_len);
        let msg: Message =
            serde_json::from_slice(&body[4..]).map_err(|e| FrameError::Message(e.to_string()))?;
        msg.validate().map_err(FrameError::Message)?;
        Ok(Packet { msg, attachment })
    }

    /// Encode into a complete frame, including the length prefix.
    pub fn encode(&self) -> Result<Vec<u8>, FrameError> {
        let json = serde_json::to_vec(&self.msg).map_err(|e| FrameError::Message(e.to_string()))?;
        if json.len() > MAX_JSON_LEN {
            return Err(FrameError::TooLarge(json.len()));
        }
        let total = 4 + json.len() + self.attachment.len();
        if total > MAX_FRAME_LEN {
            return Err(FrameError::TooLarge(total));
        }
        let mut out = Vec::with_capacity(4 + total);
        out.extend_from_slice(&(total as u32).to_be_bytes());
        out.extend_from_slice(&(json.len() as u32).to_be_bytes());
        out.extend_from_slice(&json);
        out.extend_from_slice(&self.attachment);
        Ok(out)
    }
}

/// Incrementally decode one frame from the front of `buf`.
///
/// Returns `Ok(None)` when more bytes are needed, or the packet and the number
/// of bytes consumed. Used by tests, fuzzing and non-async clients.
pub fn decode(buf: &[u8]) -> Result<Option<(Packet, usize)>, FrameError> {
    if buf.len() < 4 {
        return Ok(None);
    }
    let total = parse_header([buf[0], buf[1], buf[2], buf[3]])?;
    if buf.len() < 4 + total {
        return Ok(None);
    }
    let packet = Packet::from_body(buf[4..4 + total].to_vec())?;
    Ok(Some((packet, 4 + total)))
}

/// Structured error returned in a failed response.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ErrorBody {
    /// Machine-readable code, one of [`codes`].
    pub code: String,
    /// Human-readable explanation.
    pub message: String,
    /// What the user can do about it, when known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
}

/// Error codes used in [`ErrorBody::code`].
pub mod codes {
    pub const BAD_REQUEST: &str = "bad_request";
    pub const UNKNOWN_METHOD: &str = "unknown_method";
    pub const NOT_FOUND: &str = "not_found";
    pub const ALREADY_EXISTS: &str = "already_exists";
    pub const PERMISSION_DENIED: &str = "permission_denied";
    pub const READ_ONLY: &str = "read_only";
    pub const OUTSIDE_WORKSPACE: &str = "outside_workspace";
    pub const CONFLICT: &str = "conflict";
    pub const TOO_LARGE: &str = "too_large";
    pub const UNSUPPORTED: &str = "unsupported";
    pub const FEATURE_DISABLED: &str = "feature_disabled";
    pub const CONFIRMATION_REQUIRED: &str = "confirmation_required";
    pub const BUSY: &str = "busy";
    pub const TIMEOUT: &str = "timeout";
    pub const CANCELLED: &str = "cancelled";
    pub const IO: &str = "io";
    pub const COMMAND_FAILED: &str = "command_failed";
    pub const INTERNAL: &str = "internal";
    pub const PROTOCOL: &str = "protocol";
}

/// Every message that can appear in a frame, tagged by `t`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "lowercase", deny_unknown_fields)]
pub enum Message {
    /// First message from the client. Carries the session configuration.
    Hello {
        protocol: u32,
        client: String,
        #[serde(default)]
        config: Value,
    },
    /// Runtime's reply to `hello`.
    Welcome {
        protocol: u32,
        runtime: String,
        pid: u32,
        #[serde(default)]
        info: Value,
    },
    /// Request expecting exactly one `res` with the same id.
    Req {
        id: String,
        m: String,
        #[serde(default)]
        p: Value,
    },
    /// Fire-and-forget request (terminal input, flow-control acks).
    Note {
        m: String,
        #[serde(default)]
        p: Value,
    },
    /// Response to a `req`.
    Res {
        id: String,
        ok: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        r: Option<Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        e: Option<ErrorBody>,
    },
    /// Unsolicited event from the runtime.
    Evt {
        e: String,
        #[serde(default)]
        p: Value,
    },
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= MAX_ID_LEN
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b":_-.".contains(&b))
}

/// Method and event names: lowercase dotted identifiers such as `fs.list`.
pub fn valid_method(m: &str) -> bool {
    !m.is_empty()
        && m.len() <= MAX_METHOD_LEN
        && m.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"._".contains(&b))
        && !m.starts_with('.')
        && !m.ends_with('.')
}

impl Message {
    /// Semantic checks that serde cannot express.
    pub fn validate(&self) -> Result<(), String> {
        match self {
            Message::Hello { client, .. } if client.len() > 256 => {
                Err("client name too long".into())
            }
            Message::Req { id, m, .. } => {
                if !valid_id(id) {
                    return Err("invalid request id".into());
                }
                if !valid_method(m) {
                    return Err("invalid method name".into());
                }
                Ok(())
            }
            Message::Note { m, .. } | Message::Evt { e: m, .. } => {
                if valid_method(m) {
                    Ok(())
                } else {
                    Err("invalid method name".into())
                }
            }
            Message::Res { id, ok, r, e } => {
                if !valid_id(id) {
                    return Err("invalid request id".into());
                }
                if *ok && e.is_some() || !*ok && (e.is_none() || r.is_some()) {
                    return Err("response must carry either a result or an error".into());
                }
                Ok(())
            }
            _ => Ok(()),
        }
    }

    pub fn ok(id: impl Into<String>, r: Value) -> Message {
        Message::Res {
            id: id.into(),
            ok: true,
            r: Some(r),
            e: None,
        }
    }

    pub fn err(id: impl Into<String>, e: ErrorBody) -> Message {
        Message::Res {
            id: id.into(),
            ok: false,
            r: None,
            e: Some(e),
        }
    }

    pub fn event(name: &str, p: Value) -> Message {
        Message::Evt {
            e: name.to_string(),
            p,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;
    use serde_json::json;

    fn req(id: &str, m: &str) -> Message {
        Message::Req {
            id: id.into(),
            m: m.into(),
            p: json!({"a": 1}),
        }
    }

    #[test]
    fn roundtrip_with_attachment() {
        let p = Packet::with_attachment(req("ui:1", "fs.list"), vec![0, 1, 2, 255]);
        let bytes = p.encode().unwrap();
        let (back, used) = decode(&bytes).unwrap().unwrap();
        assert_eq!(used, bytes.len());
        assert_eq!(back, p);
    }

    #[test]
    fn incomplete_needs_more() {
        let bytes = Packet::new(req("1", "fs.list")).encode().unwrap();
        for cut in 0..bytes.len() {
            assert_eq!(decode(&bytes[..cut]).unwrap(), None, "cut at {cut}");
        }
    }

    #[test]
    fn rejects_oversized_header() {
        let mut bytes = ((MAX_FRAME_LEN + 1) as u32).to_be_bytes().to_vec();
        bytes.extend([0; 8]);
        assert_eq!(decode(&bytes), Err(FrameError::TooLarge(MAX_FRAME_LEN + 1)));
    }

    #[test]
    fn rejects_json_len_past_end() {
        let mut bytes = 8u32.to_be_bytes().to_vec();
        bytes.extend(100u32.to_be_bytes());
        bytes.extend([b'{'; 4]);
        assert_eq!(decode(&bytes), Err(FrameError::BadLength));
    }

    #[test]
    fn rejects_tiny_total_len() {
        let bytes = [0, 0, 0, 2, 0, 0];
        assert_eq!(decode(&bytes), Err(FrameError::BadLength));
    }

    #[test]
    fn rejects_bad_ids_and_methods() {
        for (id, m) in [
            ("", "fs.list"),
            ("a b", "fs.list"),
            ("1", "FS.list"),
            ("1", ".x"),
            ("1", "x."),
            ("1", ""),
        ] {
            let body = serde_json::to_vec(&json!({"t":"req","id":id,"m":m})).unwrap();
            let mut frame = ((body.len() + 4) as u32).to_be_bytes().to_vec();
            frame.extend((body.len() as u32).to_be_bytes());
            frame.extend(body);
            assert!(
                matches!(decode(&frame), Err(FrameError::Message(_))),
                "{id:?} {m:?}"
            );
        }
        let long = "x".repeat(MAX_ID_LEN + 1);
        assert!(req(&long, "a").validate().is_err());
    }

    #[test]
    fn rejects_unknown_type_and_fields() {
        for v in [
            json!({"t":"exec","cmd":"rm"}),
            json!({"t":"req","id":"1","m":"a","extra":1}),
            json!([1, 2]),
        ] {
            let body = serde_json::to_vec(&v).unwrap();
            let mut frame = ((body.len() + 4) as u32).to_be_bytes().to_vec();
            frame.extend((body.len() as u32).to_be_bytes());
            frame.extend(body);
            assert!(matches!(decode(&frame), Err(FrameError::Message(_))));
        }
    }

    #[test]
    fn response_shape_is_checked() {
        let bad = Message::Res {
            id: "1".into(),
            ok: false,
            r: None,
            e: None,
        };
        assert!(bad.validate().is_err());
        assert!(Message::ok("1", json!(null)).validate().is_ok());
    }

    #[test]
    fn encode_refuses_oversized() {
        let p = Packet::with_attachment(req("1", "a"), vec![0; MAX_FRAME_LEN]);
        assert!(matches!(p.encode(), Err(FrameError::TooLarge(_))));
    }

    proptest! {
        /// Arbitrary input never panics, and never claims to consume more
        /// than it was given.
        #[test]
        fn decode_never_panics(bytes in proptest::collection::vec(any::<u8>(), 0..512)) {
            if let Ok(Some((_, used))) = decode(&bytes) {
                prop_assert!(used <= bytes.len());
            }
        }

        /// Valid-looking length prefixes wrapped around random bodies.
        #[test]
        fn decode_random_bodies(body in proptest::collection::vec(any::<u8>(), 0..256), json_len in 0u32..300) {
            let mut frame = ((body.len() + 4) as u32).to_be_bytes().to_vec();
            frame.extend(json_len.to_be_bytes());
            frame.extend(&body);
            let _ = decode(&frame);
        }

        #[test]
        fn roundtrip_any_payload(
            id in "[A-Za-z0-9:_.-]{1,64}",
            m in "[a-z][a-z0-9_]{0,10}(\\.[a-z0-9_]{1,10}){0,3}",
            s in ".{0,64}",
            att in proptest::collection::vec(any::<u8>(), 0..256),
        ) {
            let p = Packet::with_attachment(Message::Req { id, m, p: json!({"s": s}) }, att);
            let bytes = p.encode().unwrap();
            let (back, used) = decode(&bytes).unwrap().unwrap();
            prop_assert_eq!(used, bytes.len());
            prop_assert_eq!(back, p);
        }
    }
}
