//! Session configuration sent by the Python provider in the `hello` frame.

use std::collections::BTreeMap;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SessionConfig {
    /// Directories the IDE may operate on. The first writable one is the
    /// primary workspace.
    pub roots: Vec<RootConfig>,
    /// Private runtime state: settings, experiment database, adapter scratch.
    pub data_dir: PathBuf,
    /// Interpreter used to run Python adapters and "run file" for `.py`.
    #[serde(default)]
    pub python: Option<PathBuf>,
    /// Provider description, echoed back to clients (name, limitations...).
    #[serde(default)]
    pub provider: Value,
    /// Capability gates decided by the provider. Missing entries are enabled.
    #[serde(default)]
    pub features: BTreeMap<String, FeatureGate>,
    /// Extra directories searched for agent CLIs and added to terminal PATH.
    #[serde(default)]
    pub extra_path: Vec<PathBuf>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RootConfig {
    pub id: String,
    pub path: PathBuf,
    #[serde(default)]
    pub writable: bool,
    #[serde(default)]
    pub label: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FeatureGate {
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

impl SessionConfig {
    pub fn parse(v: Value) -> Result<SessionConfig, String> {
        let cfg: SessionConfig =
            serde_json::from_value(v).map_err(|e| format!("invalid session config: {e}"))?;
        if cfg.roots.is_empty() {
            return Err("session config has no workspace roots".into());
        }
        let mut ids = std::collections::HashSet::new();
        for r in &cfg.roots {
            if r.id.is_empty()
                || r.id.len() > 32
                || !r
                    .id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
            {
                return Err(format!("invalid root id {:?}", r.id));
            }
            if !ids.insert(r.id.clone()) {
                return Err(format!("duplicate root id {:?}", r.id));
            }
            if !r.path.is_absolute() {
                return Err(format!("root {:?} must be an absolute path", r.id));
            }
        }
        if !cfg.data_dir.is_absolute() {
            return Err("data_dir must be an absolute path".into());
        }
        Ok(cfg)
    }
}
