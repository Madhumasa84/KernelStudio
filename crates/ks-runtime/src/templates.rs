//! Project templates, embedded in the runtime binary.

use std::sync::Arc;

use ks_protocol::codes;
use rustix::fs::OFlags;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::error::{RpcError, RpcResult};
use crate::fs::confine::{check_name, resolve};
use crate::server::{Ctx, PathRef, Reply, params, unknown};

struct Template {
    id: &'static str,
    name: &'static str,
    description: &'static str,
    requires: &'static str,
    open: &'static str,
    files: &'static [(&'static str, &'static str)],
}

macro_rules! files {
    ($dir:literal: $($f:literal),* $(,)?) => {
        &[$(($f, include_str!(concat!("../templates/", $dir, "/", $f)))),*]
    };
}

const TEMPLATES: &[Template] = &[
    Template {
        id: "python-ml",
        name: "Python ML (CPU)",
        description: "NumPy logistic regression with experiment tracking. No GPU needed.",
        requires: "numpy",
        open: "train.py",
        files: files!("python-ml": "README.md", "train.py", "requirements.txt", ".gitignore"),
    },
    Template {
        id: "pytorch-training",
        name: "PyTorch training",
        description: "Small MLP training loop; CPU by default, GPU when available. Safetensors checkpoints.",
        requires: "torch (preinstalled on Kaggle and Colab)",
        open: "train.py",
        files: files!("pytorch-training": "README.md", "train.py", "requirements.txt", ".gitignore"),
    },
    Template {
        id: "agent-sandbox",
        name: "Agent sandbox",
        description: "A tiny tested Python project to try coding agents and worktrees on.",
        requires: "python",
        open: "README.md",
        files: files!("agent-sandbox": "README.md", "AGENTS.md", "CLAUDE.md", "src/greet.py", "tests/test_greet.py", ".gitignore"),
    },
    Template {
        id: "rust-cli",
        name: "Rust CLI",
        description: "Hello-world command-line program with a unit test.",
        requires: "cargo (install with rustup)",
        open: "src/main.rs",
        files: files!("rust-cli": "README.md", "Cargo.toml", "src/main.rs", ".gitignore"),
    },
    Template {
        id: "mujoco-demo",
        name: "MuJoCo robotics demo (optional)",
        description: "Headless CPU physics rollout rendered to a GIF. Installs nothing until you run pip.",
        requires: "mujoco, imageio (optional)",
        open: "simulate.py",
        files: files!("mujoco-demo": "README.md", "simulate.py", "requirements.txt"),
    },
    Template {
        id: "hf-inference",
        name: "Hugging Face inference (optional)",
        description: "Text generation with trust_remote_code=False and safetensors-only loading.",
        requires: "transformers, safetensors, torch (optional)",
        open: "infer.py",
        files: files!("hf-inference": "README.md", "infer.py"),
    },
];

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CreateParams {
    template: String,
    dest: PathRef,
    name: String,
}

fn create(ctx: &Ctx, p: CreateParams) -> RpcResult<Value> {
    let t = TEMPLATES
        .iter()
        .find(|t| t.id == p.template)
        .ok_or_else(|| RpcError::not_found("unknown template"))?;
    check_name(&p.name)?;
    if p.name.starts_with('.') || p.name.starts_with('-') {
        return Err(RpcError::bad_request(
            "project name cannot start with '.' or '-'",
        ));
    }
    let root = ctx.root(&p.dest.root)?;
    root.check_writable()?;
    let dir = if p.dest.path.is_empty() {
        p.name.clone()
    } else {
        format!("{}/{}", p.dest.path, p.name)
    };
    if resolve(root, &dir, false, OFlags::PATH)?.exists() {
        return Err(
            RpcError::new(codes::ALREADY_EXISTS, format!("{dir} already exists"))
                .hint("Choose another project name."),
        );
    }
    crate::fs::mkdirs(root, &dir)?;
    let mut written = Vec::new();
    for (f, content) in t.files {
        let w = crate::fs::write_atomic(
            root,
            &format!("{dir}/{f}"),
            content.as_bytes(),
            None,
            false,
            true,
        )?;
        written.push(w.rel);
    }
    Ok(json!({"path": dir, "files": written, "open": format!("{dir}/{}", t.open)}))
}

pub async fn rpc(ctx: &Arc<Ctx>, m: &str, p: Value) -> RpcResult<Reply> {
    match m {
        "templates.list" => {
            let list: Vec<Value> = TEMPLATES
                .iter()
                .map(|t| {
                    json!({"id": t.id, "name": t.name, "description": t.description, "requires": t.requires,
                           "files": t.files.iter().map(|(f, _)| *f).collect::<Vec<_>>()})
                })
                .collect();
            Ok(json!({"templates": list}).into())
        }
        "templates.create" => {
            let p: CreateParams = params(p)?;
            let ctx = ctx.clone();
            Ok(tokio::task::spawn_blocking(move || create(&ctx, p))
                .await
                .map_err(|e| RpcError::internal(e.to_string()))??
                .into())
        }
        _ => Err(unknown(m)),
    }
}
