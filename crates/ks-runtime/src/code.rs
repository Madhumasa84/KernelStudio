//! Lint and format with the tools installed in the notebook environment.
//!
//! The text goes to the tool on standard input and its answer comes back on
//! standard output. No tool is handed a path to write to: a formatted buffer
//! reaches the disk only through `fs.write` and its revision check, and the
//! file that is linted is read through workspace confinement.
//!
//! Lint runs when a file is merely opened, so only tools whose project
//! configuration is declarative are used. A linter that loads plugins named
//! in the repository's own configuration (pylint, flake8) would run that
//! repository's code without anyone asking.

use std::ffi::{OsStr, OsString};
use std::io::Read;
use std::sync::Arc;
use std::time::Duration;

use ks_protocol::codes;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::agents::which;
use crate::error::{RpcError, RpcResult};
use crate::fs::confine::{Root, resolve, revision};
use crate::fs::{is_binary, open_regular};
use crate::server::{Ctx, PathRef, Reply, params, unknown};
use crate::term::{child_env, child_path};
use crate::util::{self, Captured};

/// Largest text that is linted or formatted.
const MAX_SOURCE: usize = 2 * 1024 * 1024;
const MAX_PROBLEMS: usize = 1000;
const MAX_REPORT: usize = 16 * 1024 * 1024;
const TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Clone, Copy)]
enum Lang {
    Python,
    Rust,
}

fn lang_of(name: &str) -> Option<Lang> {
    match name.rsplit_once('.')?.1.to_ascii_lowercase().as_str() {
        "py" | "pyi" => Some(Lang::Python),
        "rs" => Some(Lang::Rust),
        _ => None,
    }
}

pub fn is_python(name: &OsStr) -> bool {
    matches!(name.to_str().and_then(lang_of), Some(Lang::Python))
}

/// A canonical relative path as `(folder, file name)`.
fn split(rel: &str) -> (&str, &str) {
    rel.rsplit_once('/').unwrap_or(("", rel))
}

/// An installed tool, set up to run in a file's folder so that it finds the
/// project's configuration the way it does from a terminal there.
pub fn tool(ctx: &Ctx, name: &str, root: &Root, dir: &str) -> Option<tokio::process::Command> {
    let mut c = util::command(which(name, &child_path(ctx))?);
    // A notebook kernel tells its children to colour their output even when
    // it is not a terminal. These answers are read as text.
    c.envs(child_env(ctx))
        .env_remove("FORCE_COLOR")
        .env_remove("CLICOLOR_FORCE")
        .env("NO_COLOR", "1")
        .current_dir(root.abs(dir));
    Some(c)
}

/// `--stdin-filename=NAME`: what the text is called, for the tool's messages
/// and its per-file configuration.
fn stdin_name(name: &str) -> OsString {
    let mut a = OsString::from("--stdin-filename=");
    a.push(name);
    a
}

fn failed(tool: &str, what: &str, name: &str, out: &Captured) -> RpcError {
    let said: String = out.stderr_str().chars().take(600).collect();
    RpcError::new(
        codes::COMMAND_FAILED,
        format!("{tool} could not {what} {name}: {said}"),
    )
}

// ---------------------------------------------------------------- lint

#[derive(Deserialize)]
struct RuffPos {
    row: u32,
    column: u32,
}

/// One entry of `ruff check --output-format=json`. Rows and columns count
/// from 1; columns count characters.
#[derive(Deserialize)]
struct RuffProblem {
    #[serde(default)]
    code: Option<String>,
    message: String,
    location: RuffPos,
    #[serde(default)]
    end_location: Option<RuffPos>,
}

/// A syntax error or an undefined name stops the program; the rest is advice.
fn severity(code: Option<&str>) -> &'static str {
    match code {
        None | Some("invalid-syntax" | "E999" | "F821" | "F822" | "F823") => "error",
        _ => "warning",
    }
}

fn read_source(ctx: &Ctx, p: &PathRef) -> RpcResult<(String, String, Vec<u8>)> {
    let root = ctx.root(&p.root)?;
    let (res, file, st) = open_regular(root, &p.path)?;
    let mut text = Vec::new();
    file.take(MAX_SOURCE as u64 + 1).read_to_end(&mut text)?;
    if text.len() > MAX_SOURCE {
        return Err(RpcError::new(
            codes::TOO_LARGE,
            format!("{} is too large to check", res.rel),
        ));
    }
    Ok((res.rel, revision(&st), text))
}

async fn lint(ctx: &Arc<Ctx>, p: PathRef) -> RpcResult<Reply> {
    let root = ctx.root(&p.root)?;
    let c = ctx.clone();
    let (rel, rev, text) = tokio::task::spawn_blocking(move || read_source(&c, &p))
        .await
        .map_err(|e| RpcError::internal(format!("lint task failed: {e}")))??;
    let (dir, name) = split(&rel);
    let none = |hint: Option<&str>| -> RpcResult<Reply> {
        Ok(
            json!({"path": rel, "revision": rev, "tool": null, "problems": [], "truncated": false, "hint": hint})
                .into(),
        )
    };
    if !matches!(lang_of(name), Some(Lang::Python)) || is_binary(&text) {
        return none(None);
    }
    let Some(mut cmd) = tool(ctx, "ruff", root, dir) else {
        return none(Some(
            "Install ruff in the notebook's environment (pip install ruff) to see problems in Python files.",
        ));
    };
    cmd.args([
        "check",
        "--no-cache",
        "--exit-zero",
        "--force-exclude",
        "--output-format=json",
    ])
    .arg(stdin_name(name))
    .arg("-");
    let out = util::run(cmd, TIMEOUT, MAX_REPORT, Some(text)).await?;
    if !out.ok() || out.truncated {
        return Err(failed("ruff", "check", name, &out));
    }
    let mut found: Vec<RuffProblem> = serde_json::from_slice(&out.stdout).map_err(|e| {
        RpcError::new(
            codes::COMMAND_FAILED,
            format!("ruff did not print its JSON report for {name}: {e}"),
        )
    })?;
    found.sort_by_key(|f| (f.location.row, f.location.column));
    let truncated = found.len() > MAX_PROBLEMS;
    let problems: Vec<Value> = found
        .iter()
        .take(MAX_PROBLEMS)
        .map(|f| {
            let end = f.end_location.as_ref().unwrap_or(&f.location);
            json!({
                "line": f.location.row, "col": f.location.column,
                "end_line": end.row, "end_col": end.column,
                "severity": severity(f.code.as_deref()), "code": f.code,
                "message": f.message.chars().take(1000).collect::<String>(),
            })
        })
        .collect();
    Ok(
        json!({"path": rel, "revision": rev, "tool": "ruff", "problems": problems, "truncated": truncated})
            .into(),
    )
}

// ---------------------------------------------------------------- format

/// The edition of the crate a Rust file belongs to: the nearest `edition`
/// in a `Cargo.toml` between the file and the workspace root. rustfmt reads
/// text on standard input as Rust 2015 unless told, and refuses `async fn`.
fn rust_edition(root: &Root, dir: &str) -> String {
    let mut dir = dir;
    loop {
        let manifest = if dir.is_empty() {
            "Cargo.toml".to_string()
        } else {
            format!("{dir}/Cargo.toml")
        };
        if let Some(e) = read_manifest(root, &manifest).and_then(|t| edition_in(&t)) {
            return e;
        }
        if dir.is_empty() {
            return "2021".into();
        }
        dir = dir.rsplit_once('/').map_or("", |(up, _)| up);
    }
}

fn read_manifest(root: &Root, rel: &str) -> Option<String> {
    let (_, file, _) = open_regular(root, rel).ok()?;
    let mut text = String::new();
    file.take(256 * 1024).read_to_string(&mut text).ok()?;
    Some(text)
}

/// `edition = "2021"` under `[package]` or `[workspace.package]`. A crate
/// that says `edition.workspace = true` has no such line: the search goes on
/// in the folders above it.
fn edition_in(manifest: &str) -> Option<String> {
    manifest.lines().find_map(|l| {
        let v = l.trim().strip_prefix("edition")?.trim_start();
        let v = v.strip_prefix('=')?.trim().trim_matches('"');
        (v.len() == 4 && v.bytes().all(|b| b.is_ascii_digit())).then(|| v.to_string())
    })
}

fn no_formatter(message: &str, hint: &str) -> RpcError {
    RpcError::new(codes::UNSUPPORTED, message).hint(hint)
}

async fn format(ctx: &Arc<Ctx>, p: PathRef, text: Vec<u8>) -> RpcResult<Reply> {
    if text.len() > MAX_SOURCE {
        return Err(RpcError::new(
            codes::TOO_LARGE,
            "the text is too large to format",
        ));
    }
    let root = ctx.root(&p.root)?;
    // The file need not exist yet; its folder does.
    let res = resolve(root, &p.path, true, rustix::fs::OFlags::PATH)?;
    res.name()?;
    let (dir, name) = split(&res.rel);
    let (program, mut cmd) = match lang_of(name) {
        Some(Lang::Python) => ["ruff", "black"]
            .into_iter()
            .find_map(|t| tool(ctx, t, root, dir).map(|c| (t, c)))
            .ok_or_else(|| {
                no_formatter(
                    "no Python formatter is installed",
                    "Install ruff or black in the notebook's environment, for example: pip install ruff",
                )
            })?,
        Some(Lang::Rust) => tool(ctx, "rustfmt", root, dir)
            .map(|c| ("rustfmt", c))
            .ok_or_else(|| {
                no_formatter(
                    "rustfmt is not installed",
                    "Install it with: rustup component add rustfmt",
                )
            })?,
        None => {
            return Err(no_formatter(
                &format!("there is no formatter for {name}"),
                "Python files are formatted with ruff or black, Rust files with rustfmt.",
            ));
        }
    };
    match program {
        "ruff" => cmd
            .args(["format", "--no-cache", "--force-exclude"])
            .arg(stdin_name(name))
            .arg("-"),
        "black" => cmd.arg("-q").arg(stdin_name(name)).arg("-"),
        _ => cmd
            .arg(format!("--edition={}", rust_edition(root, dir)))
            .arg("--emit=stdout"),
    };
    let out = util::run(cmd, TIMEOUT, 2 * MAX_SOURCE, Some(text.clone())).await?;
    if !out.ok() || out.truncated {
        return Err(failed(program, "format", name, &out));
    }
    // A formatter that answers with nothing for a file that had something
    // in it has not formatted it; never hand back an empty buffer.
    let emptied =
        out.stdout.iter().all(u8::is_ascii_whitespace) && !text.iter().all(u8::is_ascii_whitespace);
    if emptied || out.stdout == text {
        return Ok(json!({"tool": program, "changed": false}).into());
    }
    if std::str::from_utf8(&out.stdout).is_err() {
        return Err(RpcError::new(
            codes::COMMAND_FAILED,
            format!("{program} printed text that is not UTF-8 for {name}"),
        ));
    }
    Ok(Reply::with(
        json!({"tool": program, "changed": true}),
        out.stdout,
    ))
}

pub async fn rpc(ctx: &Arc<Ctx>, m: &str, p: Value, att: Vec<u8>) -> RpcResult<Reply> {
    match m {
        "code.lint" => lint(ctx, params(p)?).await,
        "code.format" => format(ctx, params(p)?, att).await,
        _ => Err(unknown(m)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_edition_line() {
        assert_eq!(
            edition_in("[package]\nname = \"a\"\nedition = \"2021\"\n").as_deref(),
            Some("2021")
        );
        assert_eq!(
            edition_in("[workspace.package]\n  edition=\"2024\"\n").as_deref(),
            Some("2024")
        );
        assert_eq!(edition_in("[package]\nedition.workspace = true\n"), None);
        assert_eq!(edition_in("edition = \"next\"\n"), None);
    }

    #[test]
    fn grades_problems() {
        assert_eq!(severity(Some("F821")), "error");
        assert_eq!(severity(Some("invalid-syntax")), "error");
        assert_eq!(severity(None), "error");
        assert_eq!(severity(Some("F401")), "warning");
    }
}
