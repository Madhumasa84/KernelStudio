//! User settings, stored as JSON in the session data directory so they
//! travel with workspace exports. The frontend owns most keys; the runtime
//! validates only what it acts on (custom agent definitions).

use std::path::PathBuf;
use std::sync::Arc;

use serde::Deserialize;
use serde_json::{Value, json};

use crate::error::{RpcError, RpcResult};
use crate::server::{Ctx, Reply, params, unknown};

const MAX_SETTINGS: usize = 64 * 1024;

/// A user-defined CLI agent (settings key `agents.custom`).
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CustomAgent {
    pub id: String,
    pub name: String,
    pub command: Vec<String>,
    #[serde(default)]
    pub install: Option<Vec<String>>,
    #[serde(default)]
    pub version_args: Option<Vec<String>>,
    #[serde(default)]
    pub auth: Option<String>,
    #[serde(default)]
    pub docs: Option<String>,
}

impl CustomAgent {
    fn validate(&self) -> Result<(), String> {
        let id_ok = !self.id.is_empty()
            && self.id.len() <= 32
            && self
                .id
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
        if !id_ok {
            return Err(format!(
                "custom agent id {:?} must be 1-32 chars of a-z, 0-9, -",
                self.id
            ));
        }
        let argv_ok = |v: &[String]| {
            !v.is_empty() && v.len() <= 32 && v.iter().all(|a| a.len() <= 1024 && !a.contains('\0'))
        };
        if !argv_ok(&self.command) || self.command[0].is_empty() {
            return Err(format!(
                "custom agent {:?} needs a command (1-32 arguments)",
                self.id
            ));
        }
        if let Some(i) = &self.install
            && !argv_ok(i)
        {
            return Err(format!(
                "custom agent {:?} has an invalid install command",
                self.id
            ));
        }
        Ok(())
    }
}

pub fn path(ctx: &Ctx) -> PathBuf {
    ctx.cfg.data_dir.join("settings.json")
}

pub fn load(ctx: &Ctx) -> Value {
    std::fs::read(path(ctx))
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}))
}

pub fn custom_agents(ctx: &Ctx) -> Vec<CustomAgent> {
    let s = load(ctx);
    s.pointer("/agents/custom")
        .and_then(|v| serde_json::from_value::<Vec<CustomAgent>>(v.clone()).ok())
        .map(|v| v.into_iter().filter(|a| a.validate().is_ok()).collect())
        .unwrap_or_default()
}

/// The part of the settings that stays with this workspace: a file's run
/// options are commands and environment values. An archive does not carry
/// them out, and one made elsewhere cannot bring them in.
const LOCAL_ONLY: &str = "run";

/// The settings as a workspace archive holds them.
pub fn portable(ctx: &Ctx) -> Value {
    let mut s = load(ctx);
    if let Some(o) = s.as_object_mut() {
        o.remove(LOCAL_ONLY);
    }
    s
}

/// Take the settings of a workspace archive, keeping the local part.
pub fn adopt(ctx: &Ctx, mut v: Value) -> RpcResult<()> {
    validate(&v)?;
    if let Some(o) = v.as_object_mut() {
        match load(ctx).get(LOCAL_ONLY) {
            Some(local) => o.insert(LOCAL_ONLY.into(), local.clone()),
            None => o.remove(LOCAL_ONLY),
        };
    }
    write_private(&path(ctx), &serde_json::to_vec_pretty(&v)?)
}

pub fn validate(v: &Value) -> RpcResult<()> {
    if !v.is_object() {
        return Err(RpcError::bad_request("settings must be a JSON object"));
    }
    if serde_json::to_vec(v)?.len() > MAX_SETTINGS {
        return Err(RpcError::bad_request("settings are too large"));
    }
    if let Some(c) = v.pointer("/agents/custom") {
        let list: Vec<CustomAgent> = serde_json::from_value(c.clone())
            .map_err(|e| RpcError::bad_request(format!("agents.custom: {e}")))?;
        for a in &list {
            a.validate().map_err(RpcError::bad_request)?;
        }
    }
    Ok(())
}

/// Atomic write inside the private data directory.
fn write_private(path: &std::path::Path, data: &[u8]) -> RpcResult<()> {
    let tmp = path.with_extension(format!("tmp-{}", std::process::id()));
    std::fs::write(&tmp, data)?;
    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        e.into()
    })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SetParams {
    settings: Value,
}

pub async fn rpc(ctx: &Arc<Ctx>, m: &str, p: Value) -> RpcResult<Reply> {
    match m {
        "settings.get" => Ok(json!({"settings": load(ctx)}).into()),
        "settings.set" => {
            let p: SetParams = params(p)?;
            validate(&p.settings)?;
            write_private(&path(ctx), &serde_json::to_vec_pretty(&p.settings)?)?;
            Ok(json!({"settings": p.settings}).into())
        }
        _ => Err(unknown(m)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_custom_agents() {
        assert!(validate(&json!({"theme": "dark"})).is_ok());
        assert!(validate(&json!({"agents": {"custom": [{"id": "my-agent", "name": "Mine", "command": ["mine", "--tui"]}]}})).is_ok());
        assert!(
            validate(
                &json!({"agents": {"custom": [{"id": "Bad Id", "name": "x", "command": ["x"]}]}})
            )
            .is_err()
        );
        assert!(
            validate(&json!({"agents": {"custom": [{"id": "x", "name": "x", "command": []}]}}))
                .is_err()
        );
        assert!(validate(&json!({"agents": {"custom": [{"id": "x", "name": "x", "command": ["x"], "evil": 1}]}})).is_err());
        assert!(validate(&json!([1])).is_err());
    }
}
