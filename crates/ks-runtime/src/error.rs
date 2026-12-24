//! Typed RPC errors. Every failure that reaches the client carries a stable
//! code from [`ks_protocol::codes`], a message, and where possible a hint
//! telling the user how to recover.

use ks_protocol::{ErrorBody, codes};
use serde_json::Value;

#[derive(Debug, Clone)]
pub struct RpcError {
    pub code: &'static str,
    pub message: String,
    pub hint: Option<String>,
    pub details: Option<Value>,
}

pub type RpcResult<T> = Result<T, RpcError>;

impl RpcError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        RpcError {
            code,
            message: message.into(),
            hint: None,
            details: None,
        }
    }

    pub fn hint(mut self, hint: impl Into<String>) -> Self {
        self.hint = Some(hint.into());
        self
    }

    pub fn details(mut self, details: Value) -> Self {
        self.details = Some(details);
        self
    }

    pub fn bad_request(message: impl Into<String>) -> Self {
        Self::new(codes::BAD_REQUEST, message)
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new(codes::NOT_FOUND, message)
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self::new(codes::INTERNAL, message)
    }

    /// Destructive or remote operations must be confirmed by the user; the
    /// client re-sends the request with `"confirm": true` after asking.
    pub fn confirm(action: &str) -> Self {
        Self::new(
            codes::CONFIRMATION_REQUIRED,
            format!("{action} requires explicit confirmation"),
        )
        .hint("Re-send the request with \"confirm\": true after the user approves it.")
    }

    pub fn into_body(self) -> ErrorBody {
        ErrorBody {
            code: self.code.to_string(),
            message: self.message,
            hint: self.hint,
            details: self.details,
        }
    }
}

impl std::fmt::Display for RpcError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl From<std::io::Error> for RpcError {
    fn from(e: std::io::Error) -> Self {
        use std::io::ErrorKind as K;
        let code = match e.kind() {
            K::NotFound => codes::NOT_FOUND,
            K::PermissionDenied => codes::PERMISSION_DENIED,
            K::AlreadyExists => codes::ALREADY_EXISTS,
            K::ReadOnlyFilesystem => codes::READ_ONLY,
            K::TimedOut => codes::TIMEOUT,
            K::StorageFull | K::QuotaExceeded => {
                return RpcError::new(codes::IO, e.to_string())
                    .hint("The disk is full. Free space in the workspace and try again.");
            }
            K::NotADirectory => {
                return RpcError::bad_request("a folder was expected, but the path is a file")
                    .hint("Choose a folder, or check the path.");
            }
            K::IsADirectory => {
                return RpcError::bad_request("a file was expected, but the path is a folder")
                    .hint("Choose a file inside the folder.");
            }
            _ => codes::IO,
        };
        RpcError::new(code, e.to_string())
    }
}

impl From<rustix::io::Errno> for RpcError {
    fn from(e: rustix::io::Errno) -> Self {
        std::io::Error::from(e).into()
    }
}

impl From<serde_json::Error> for RpcError {
    fn from(e: serde_json::Error) -> Self {
        RpcError::bad_request(format!("invalid parameters: {e}"))
    }
}

impl From<rusqlite::Error> for RpcError {
    fn from(e: rusqlite::Error) -> Self {
        RpcError::new(codes::IO, format!("experiment database: {e}"))
    }
}
