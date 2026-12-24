//! Coding-agent manager.
//!
//! Agents are launched as their own native interactive CLIs inside a PTY,
//! exactly as a user would run them in a terminal. KernelStudio does not
//! parse their output, does not depend on private protocols, does not add
//! permission-bypass flags, and never reads their credential files: each
//! agent's own sign-in flow and safety prompts stay in charge.
//!
//! Optional git worktrees let several agents work on separate branches of
//! the same repository at once. Nothing is merged automatically.

use std::collections::HashMap;
use std::ffi::OsString;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use ks_protocol::codes;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::error::{RpcError, RpcResult};
use crate::server::{Ctx, PathRef, Reply, params, unknown};
use crate::settings::{self, CustomAgent};
use crate::term::{self, SpawnSpec, child_path, dir_path};
use crate::util;

const VERSION_TTL: Duration = Duration::from_secs(120);

#[derive(Default)]
pub struct AgentState {
    versions: Mutex<HashMap<String, (Instant, Option<String>)>>,
}

/// How an agent is installed. Commands are fixed argv (or a fixed script),
/// shown to the user verbatim before they confirm.
#[derive(Clone)]
enum Install {
    Npm(&'static str),
    /// npm when available, otherwise the vendor's official install script.
    NpmOrScript(&'static str, &'static str),
    /// `python -m pip install aider-install && aider-install`, which installs
    /// aider into its own isolated environment so it cannot disturb the
    /// notebook's ML packages.
    AiderScript,
}

struct Builtin {
    id: &'static str,
    name: &'static str,
    bin: &'static str,
    install: Install,
    auth: &'static str,
    docs: &'static str,
    description: &'static str,
}

const BUILTINS: &[Builtin] = &[
    Builtin {
        id: "claude",
        name: "Claude Code",
        bin: "claude",
        install: Install::NpmOrScript(
            "@anthropic-ai/claude-code",
            "curl -fsSL https://claude.ai/install.sh | bash",
        ),
        auth: "Launch Claude Code, choose a sign-in method (Claude subscription or Anthropic Console), open the link it shows, then paste the code you get back into its terminal. Or provide ANTHROPIC_API_KEY through your notebook's secrets manager before launching KernelStudio.",
        docs: "https://docs.anthropic.com/en/docs/claude-code/overview",
        description: "Anthropic's agentic coding CLI.",
    },
    Builtin {
        id: "codex",
        name: "Codex CLI",
        bin: "codex",
        install: Install::Npm("@openai/codex"),
        auth: "In a terminal run `codex login --device-auth` and finish the device-code sign-in in your browser, or provide OPENAI_API_KEY and run `printenv OPENAI_API_KEY | codex login --with-api-key`.",
        docs: "https://developers.openai.com/codex/cli",
        description: "OpenAI's coding agent CLI.",
    },
    Builtin {
        id: "gemini",
        name: "Gemini CLI",
        bin: "gemini",
        install: Install::Npm("@google/gemini-cli"),
        auth: "Run `gemini` and choose a sign-in method, or provide GEMINI_API_KEY through your notebook's secrets manager.",
        docs: "https://github.com/google-gemini/gemini-cli",
        description: "Google's open-source Gemini agent CLI.",
    },
    Builtin {
        id: "opencode",
        name: "OpenCode",
        bin: "opencode",
        install: Install::Npm("opencode-ai"),
        auth: "Run `opencode auth login` in a terminal and choose a provider.",
        docs: "https://opencode.ai/docs",
        description: "Open-source terminal coding agent.",
    },
    Builtin {
        id: "aider",
        name: "Aider",
        bin: "aider",
        install: Install::AiderScript,
        auth: "Provide your model provider's API key (e.g. ANTHROPIC_API_KEY or OPENAI_API_KEY) through your notebook's secrets manager.",
        docs: "https://aider.chat/docs/install.html",
        description: "AI pair programming in your terminal.",
    },
];

/// An agent definition, built-in or user-configured.
struct Agent {
    id: String,
    name: String,
    command: Vec<String>,
    install: Option<Vec<String>>,
    version_args: Vec<String>,
    auth: String,
    docs: Option<String>,
    description: String,
    custom: bool,
}

pub fn which(name: &str, path: &OsString) -> Option<PathBuf> {
    if name.contains('/') {
        let p = PathBuf::from(name);
        return is_exec(&p).then_some(p);
    }
    std::env::split_paths(path)
        .map(|d| d.join(name))
        .find(|p| is_exec(p))
}

fn is_exec(p: &Path) -> bool {
    std::fs::metadata(p)
        .map(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
        .unwrap_or(false)
}

fn install_argv(ctx: &Ctx, i: &Install, path: &OsString) -> Vec<String> {
    let npm = |pkg: &str| vec!["npm".to_string(), "install".into(), "-g".into(), pkg.into()];
    match i {
        Install::Npm(pkg) => npm(pkg),
        Install::NpmOrScript(pkg, script) => {
            if which("npm", path).is_some() {
                npm(pkg)
            } else {
                vec!["bash".into(), "-c".into(), (*script).into()]
            }
        }
        Install::AiderScript => vec![
            "bash".into(),
            "-c".into(),
            "set -e; \"$0\" -m pip install aider-install; aider-install".into(),
            ctx.python().to_string_lossy().into_owned(),
        ],
    }
}

/// `npm install -g` writes into npm's global prefix. When that is not
/// writable (a system Node used by a non-root user), the install goes to
/// ~/.npm-global instead, which terminals already have on PATH (see
/// [`term::child_path`]). Only the install process gets this setting: user
/// shells keep their own npm configuration (nvm refuses a set prefix).
async fn npm_user_prefix(ctx: &Ctx) -> Option<PathBuf> {
    if std::env::var_os("NPM_CONFIG_PREFIX").is_some() {
        return None;
    }
    let mut cmd = util::command("npm");
    cmd.args(["prefix", "-g"]).env("PATH", child_path(ctx));
    let out = util::run(cmd, Duration::from_secs(30), 4096, None)
        .await
        .ok()
        .filter(|c| c.ok())?;
    let prefix = PathBuf::from(out.stdout_str().trim());
    let modules = prefix.join("lib/node_modules");
    let probe = if modules.exists() { modules } else { prefix };
    if rustix::fs::access(&probe, rustix::fs::Access::WRITE_OK).is_ok() {
        return None;
    }
    std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".npm-global"))
}

fn all_agents(ctx: &Ctx) -> Vec<Agent> {
    let path = child_path(ctx);
    let mut v: Vec<Agent> = BUILTINS
        .iter()
        .map(|b| Agent {
            id: b.id.into(),
            name: b.name.into(),
            command: vec![b.bin.into()],
            install: Some(install_argv(ctx, &b.install, &path)),
            version_args: vec!["--version".into()],
            auth: b.auth.into(),
            docs: Some(b.docs.into()),
            description: b.description.into(),
            custom: false,
        })
        .collect();
    for c in settings::custom_agents(ctx) {
        if v.iter().any(|a| a.id == c.id) {
            continue;
        }
        let CustomAgent {
            id,
            name,
            command,
            install,
            version_args,
            auth,
            docs,
        } = c;
        v.push(Agent {
            id,
            name,
            command,
            install,
            version_args: version_args.unwrap_or_else(|| vec!["--version".into()]),
            auth: auth.unwrap_or_else(|| {
                "See this agent's documentation for sign-in instructions.".into()
            }),
            docs,
            description: "User-configured agent".into(),
            custom: true,
        });
    }
    v
}

async fn version(ctx: &Ctx, a: &Agent, bin: &Path, refresh: bool) -> Option<String> {
    if !refresh
        && let Some((at, v)) = ctx.agents.versions.lock().unwrap().get(&a.id)
        && at.elapsed() < VERSION_TTL
    {
        return v.clone();
    }
    let mut cmd = util::command(bin);
    cmd.args(&a.version_args)
        .env("PATH", child_path(ctx))
        .env("NO_COLOR", "1");
    let v = util::run(cmd, Duration::from_secs(10), 16 * 1024, None)
        .await
        .ok()
        .filter(|c| c.ok())
        .and_then(|c| {
            let s = c.stdout_str();
            let line = s
                .lines()
                .find(|l| !l.trim().is_empty())?
                .trim()
                .chars()
                .take(120)
                .collect::<String>();
            Some(line)
        });
    ctx.agents
        .versions
        .lock()
        .unwrap()
        .insert(a.id.clone(), (Instant::now(), v.clone()));
    v
}

async fn node_version(ctx: &Ctx) -> Option<String> {
    let mut cmd = util::command("node");
    cmd.arg("--version").env("PATH", child_path(ctx));
    util::run(cmd, Duration::from_secs(5), 1024, None)
        .await
        .ok()
        .filter(|c| c.ok())
        .map(|c| c.stdout_str().trim().to_string())
}

async fn list(ctx: &Arc<Ctx>, refresh: bool) -> RpcResult<Value> {
    let path = child_path(ctx);
    let mut tasks = Vec::new();
    for a in all_agents(ctx) {
        let ctx = ctx.clone();
        let bin = which(&a.command[0], &path);
        tasks.push(tokio::spawn(async move {
            let ver = match &bin {
                Some(b) => version(&ctx, &a, b, refresh).await,
                None => None,
            };
            json!({
                "id": a.id, "name": a.name, "description": a.description, "command": a.command,
                "installed": bin.is_some(), "path": bin, "version": ver,
                "install": a.install.as_ref().map(|i| json!({"argv": i, "display": display(i)})),
                "auth": a.auth, "docs": a.docs, "custom": a.custom,
            })
        }));
    }
    let mut agents = Vec::new();
    for t in tasks {
        if let Ok(v) = t.await {
            agents.push(v);
        }
    }
    let sessions: Vec<Value> = ctx
        .terms
        .list()
        .iter()
        .filter(|t| t.kind == "agent")
        .map(|t| t.info())
        .collect();
    Ok(json!({
        "agents": agents, "sessions": sessions,
        "node": node_version(ctx).await, "npm": which("npm", &path).is_some(),
        "enabled": ctx.require("agents").is_ok(),
    }))
}

fn display(argv: &[String]) -> String {
    if argv.len() >= 3 && argv[0] == "bash" && argv[1] == "-c" {
        return argv[2].replace(
            "\"$0\"",
            argv.get(3).map(String::as_str).unwrap_or("python"),
        );
    }
    argv.join(" ")
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WorktreeReq {
    branch: String,
    #[serde(default)]
    base: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LaunchParams {
    agent: String,
    cwd: PathRef,
    #[serde(default)]
    worktree: Option<WorktreeReq>,
    #[serde(default)]
    cols: Option<u16>,
    #[serde(default)]
    rows: Option<u16>,
}

async fn launch(ctx: &Arc<Ctx>, p: LaunchParams) -> RpcResult<Value> {
    ctx.require("agents")?;
    ctx.require("terminal")?;
    let agent = all_agents(ctx)
        .into_iter()
        .find(|a| a.id == p.agent)
        .ok_or_else(|| RpcError::not_found(format!("unknown agent {:?}", p.agent)))?;
    let bin = which(&agent.command[0], &child_path(ctx)).ok_or_else(|| {
        RpcError::new(
            codes::UNSUPPORTED,
            format!("{} is not installed", agent.name),
        )
        .hint("Install it from the Agents panel, then launch again.")
    })?;
    let (cwd, worktree) = match &p.worktree {
        Some(w) => {
            let path = crate::git::add_worktree(ctx, &p.cwd, &w.branch, w.base.as_deref()).await?;
            (path.clone(), json!({"path": path, "branch": w.branch}))
        }
        None => (dir_path(ctx, &p.cwd)?, Value::Null),
    };
    let mut argv: Vec<OsString> = vec![bin.into_os_string()];
    argv.extend(agent.command[1..].iter().map(OsString::from));
    let meta = json!({"agent": agent.id, "agent_name": agent.name, "cwd": p.cwd.path, "root": p.cwd.root, "worktree": worktree});
    let spec = SpawnSpec {
        kind: "agent".into(),
        name: agent.name.clone(),
        argv,
        cwd,
        env: vec![("KERNELSTUDIO_AGENT".into(), agent.id.clone())],
        meta: meta.clone(),
        cols: p.cols.unwrap_or(100),
        rows: p.rows.unwrap_or(30),
    };
    let ctx2 = ctx.clone();
    let t = tokio::task::spawn_blocking(move || term::spawn(&ctx2, spec))
        .await
        .map_err(|e| RpcError::internal(e.to_string()))??;
    let info = t.info();
    ctx.out
        .event("agent.started", json!({"terminal": t.id, "meta": meta}))
        .await;
    Ok(info)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SessionParams {
    terminal: u32,
}

pub async fn rpc(ctx: &Arc<Ctx>, m: &str, p: Value) -> RpcResult<Reply> {
    match m {
        "agents.list" => {
            #[derive(Deserialize, Default)]
            #[serde(deny_unknown_fields)]
            struct P {
                #[serde(default)]
                refresh: bool,
            }
            let p: P = params(p)?;
            Ok(list(ctx, p.refresh).await?.into())
        }
        "agents.install" => {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct P {
                agent: String,
                #[serde(default)]
                confirm: bool,
            }
            let p: P = params(p)?;
            ctx.require("agents")?;
            ctx.require("terminal")?;
            let agent = all_agents(ctx)
                .into_iter()
                .find(|a| a.id == p.agent)
                .ok_or_else(|| RpcError::not_found(format!("unknown agent {:?}", p.agent)))?;
            let argv = agent.install.clone().ok_or_else(|| {
                RpcError::new(codes::UNSUPPORTED, "no install command configured")
            })?;
            let prefix = if argv.first().map(String::as_str) == Some("npm") {
                npm_user_prefix(ctx).await
            } else {
                None
            };
            if !p.confirm {
                let into = prefix
                    .as_ref()
                    .map(|d| format!(" into {}", d.display()))
                    .unwrap_or_default();
                return Err(RpcError::confirm(&format!(
                    "installing {} ({}){into}",
                    agent.name,
                    display(&argv)
                )));
            }
            let cwd = ctx.cfg.data_dir.clone();
            let env = prefix
                .map(|d| {
                    vec![(
                        "NPM_CONFIG_PREFIX".to_string(),
                        d.to_string_lossy().into_owned(),
                    )]
                })
                .unwrap_or_default();
            let spec = SpawnSpec {
                kind: "install".into(),
                name: format!("install {}", agent.name),
                argv: argv.iter().map(OsString::from).collect(),
                cwd,
                env,
                meta: json!({"agent": agent.id}),
                cols: 100,
                rows: 24,
            };
            let ctx2 = ctx.clone();
            let t = tokio::task::spawn_blocking(move || term::spawn(&ctx2, spec))
                .await
                .map_err(|e| RpcError::internal(e.to_string()))??;
            ctx.agents.versions.lock().unwrap().remove(&agent.id);
            Ok(json!({"terminal": t.info()}).into())
        }
        "agents.launch" => Ok(launch(ctx, params(p)?).await?.into()),
        "agents.sessions" => {
            let s: Vec<Value> = ctx
                .terms
                .list()
                .iter()
                .filter(|t| t.kind == "agent")
                .map(|t| t.info())
                .collect();
            Ok(json!({"sessions": s}).into())
        }
        "agents.stop" => {
            let p: SessionParams = params(p)?;
            let t = ctx.terms.get(p.terminal)?;
            if t.kind != "agent" {
                return Err(RpcError::bad_request("not an agent session"));
            }
            term::close(ctx, p.terminal, true).await
        }
        "agents.restart" => {
            let p: SessionParams = params(p)?;
            let t = ctx.terms.get(p.terminal)?;
            if t.kind != "agent" {
                return Err(RpcError::bad_request("not an agent session"));
            }
            let agent = t.meta["agent"].as_str().unwrap_or_default().to_string();
            // Restart in the same directory (an existing worktree is reused).
            let cwd_abs = PathBuf::from(&t.cwd);
            let root = ctx
                .roots
                .iter()
                .find(|r| r.rel_of(&cwd_abs).is_some())
                .ok_or_else(|| {
                    RpcError::new(
                        codes::OUTSIDE_WORKSPACE,
                        "agent directory is no longer in a workspace root",
                    )
                })?;
            let cwd = PathRef {
                root: root.id.clone(),
                path: root.rel_of(&cwd_abs).unwrap_or_default(),
            };
            term::close(ctx, p.terminal, true).await?;
            let started = Instant::now();
            while t.running() && started.elapsed() < Duration::from_secs(4) {
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            Ok(launch(
                ctx,
                LaunchParams {
                    agent,
                    cwd,
                    worktree: None,
                    cols: None,
                    rows: None,
                },
            )
            .await?
            .into())
        }
        _ => Err(unknown(m)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn display_hides_positional_python() {
        let argv: Vec<String> = [
            "bash",
            "-c",
            "set -e; \"$0\" -m pip install aider-install; aider-install",
            "/usr/bin/python3",
        ]
        .map(String::from)
        .to_vec();
        assert_eq!(
            display(&argv),
            "set -e; /usr/bin/python3 -m pip install aider-install; aider-install"
        );
        assert_eq!(
            display(&["npm".into(), "install".into(), "-g".into(), "x".into()]),
            "npm install -g x"
        );
    }

    #[test]
    fn which_finds_executables_only() {
        let t = tempfile::tempdir().unwrap();
        std::fs::write(t.path().join("tool"), "#!/bin/sh\n").unwrap();
        std::fs::write(t.path().join("data"), "").unwrap();
        std::fs::set_permissions(
            t.path().join("tool"),
            std::fs::Permissions::from_mode(0o755),
        )
        .unwrap();
        let path = std::env::join_paths([t.path()]).unwrap();
        assert!(which("tool", &path).is_some());
        assert!(which("data", &path).is_none());
        assert!(which("missing", &path).is_none());
    }
}
