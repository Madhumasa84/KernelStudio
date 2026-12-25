//! Dataset inspection.
//!
//! CSV/TSV and JSON Lines are previewed here with streaming reads: at most
//! [`MAX_PREVIEW_ROWS`] rows are returned and statistics cover a bounded
//! sample, so a multi-gigabyte file costs the same as a small one. Parquet
//! is delegated to the Python adapter (pyarrow reads only metadata and the
//! first row group). Attached datasets (read-only roots) are listed with
//! bounded size accounting.

use std::collections::{BTreeMap, HashSet};
use std::io::{BufRead, BufReader, Read};
use std::os::fd::AsFd;
use std::sync::Arc;

use ks_protocol::codes;
use rustix::fs::OFlags;
use serde::Deserialize;
use serde_json::{Map, Value, json};

use crate::error::{RpcError, RpcResult};
use crate::fs::confine::{file_kind, resolve};
use crate::fs::{open_regular, tree_size};
use crate::server::{Ctx, PathRef, Reply, params, unknown};

const MAX_PREVIEW_ROWS: usize = 500;
const STATS_ROWS: usize = 20_000;
const STATS_BYTES: u64 = 64 * 1024 * 1024;
const MAX_COLS: usize = 200;
const MAX_CELL: usize = 500;
const MAX_LINE: usize = 1024 * 1024;

#[derive(Default, Clone)]
struct ColStats {
    count: u64,
    nulls: u64,
    numeric: u64,
    ints: u64,
    bools: u64,
    min: Option<f64>,
    max: Option<f64>,
    sum: f64,
    distinct: HashSet<String>,
    distinct_overflow: bool,
}

impl ColStats {
    fn add(&mut self, cell: Option<&str>) {
        self.count += 1;
        let Some(s) = cell
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != "null" && *s != "NA" && *s != "NaN")
        else {
            self.nulls += 1;
            return;
        };
        if let Ok(v) = s.parse::<f64>() {
            if v.is_finite() {
                self.numeric += 1;
                if s.parse::<i64>().is_ok() {
                    self.ints += 1;
                }
                self.min = Some(self.min.map_or(v, |m| m.min(v)));
                self.max = Some(self.max.map_or(v, |m| m.max(v)));
                self.sum += v;
            }
        } else if matches!(s.to_ascii_lowercase().as_str(), "true" | "false") {
            self.bools += 1;
        }
        if !self.distinct_overflow {
            self.distinct.insert(s.chars().take(100).collect());
            if self.distinct.len() > 1000 {
                self.distinct_overflow = true;
                self.distinct.clear();
            }
        }
    }

    fn json(&self, name: &str) -> Value {
        let non_null = self.count - self.nulls;
        let dtype = if non_null == 0 {
            "empty"
        } else if self.ints == non_null {
            "integer"
        } else if self.numeric == non_null {
            "float"
        } else if self.bools == non_null {
            "boolean"
        } else {
            "string"
        };
        let numeric = matches!(dtype, "integer" | "float");
        json!({
            "name": name, "type": dtype, "count": self.count, "nulls": self.nulls,
            "min": if numeric { self.min } else { None }, "max": if numeric { self.max } else { None },
            "mean": if numeric && non_null > 0 { Some(self.sum / non_null as f64) } else { None },
            "distinct": if self.distinct_overflow { None } else { Some(self.distinct.len()) },
        })
    }
}

fn clip(s: &str) -> Value {
    if s.len() > MAX_CELL {
        json!(format!("{}…", s.chars().take(MAX_CELL).collect::<String>()))
    } else {
        json!(s)
    }
}

pub fn preview_csv<R: Read>(r: R, delimiter: u8, limit: usize) -> RpcResult<Value> {
    let counted = CountingReader { inner: r, n: 0 };
    let mut rdr = csv::ReaderBuilder::new()
        .delimiter(delimiter)
        .flexible(true)
        .from_reader(counted);
    let headers: Vec<String> = rdr
        .headers()
        .map_err(|e| RpcError::bad_request(format!("cannot parse header: {e}")))?
        .iter()
        .take(MAX_COLS)
        .map(str::to_string)
        .collect();
    let mut stats = vec![ColStats::default(); headers.len()];
    let mut rows = Vec::new();
    let mut sampled = 0usize;
    let mut errors = 0usize;
    let mut complete = true;
    for rec in rdr.records() {
        let Ok(rec) = rec else {
            errors += 1;
            if errors > 100 {
                break;
            }
            continue;
        };
        if rows.len() < limit {
            rows.push(Value::Array(rec.iter().take(MAX_COLS).map(clip).collect()));
        }
        for (i, s) in stats.iter_mut().enumerate() {
            s.add(rec.get(i));
        }
        sampled += 1;
        if sampled >= STATS_ROWS || rec.position().is_some_and(|p| p.byte() > STATS_BYTES) {
            complete = false;
            break;
        }
    }
    let columns: Vec<Value> = headers.iter().zip(&stats).map(|(h, s)| s.json(h)).collect();
    Ok(
        json!({"columns": columns, "rows": rows, "sampled_rows": sampled, "complete": complete, "parse_errors": errors}),
    )
}

struct CountingReader<R> {
    inner: R,
    n: u64,
}

impl<R: Read> Read for CountingReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let k = self.inner.read(buf)?;
        self.n += k as u64;
        Ok(k)
    }
}

pub fn preview_jsonl<R: Read>(r: R, limit: usize) -> RpcResult<Value> {
    let mut reader = BufReader::new(r);
    let mut keys: Vec<String> = Vec::new();
    let mut stats: BTreeMap<String, ColStats> = BTreeMap::new();
    let mut objs: Vec<Map<String, Value>> = Vec::new();
    let (mut sampled, mut errors, mut bytes) = (0usize, 0usize, 0u64);
    let mut complete = true;
    let mut line = Vec::new();
    loop {
        line.clear();
        let n = (&mut reader)
            .take(MAX_LINE as u64 + 1)
            .read_until(b'\n', &mut line)?;
        if n == 0 {
            break;
        }
        bytes += n as u64;
        if line.len() > MAX_LINE {
            errors += 1;
            // Skip the rest of an oversized line.
            let mut sink = Vec::new();
            reader.read_until(b'\n', &mut sink)?;
            continue;
        }
        let text = String::from_utf8_lossy(&line);
        if text.trim().is_empty() {
            continue;
        }
        let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(&text) else {
            errors += 1;
            if errors > 100 {
                break;
            }
            continue;
        };
        for k in obj.keys() {
            if keys.len() < MAX_COLS && !stats.contains_key(k) {
                keys.push(k.clone());
                stats.insert(
                    k.clone(),
                    ColStats {
                        count: sampled as u64,
                        nulls: sampled as u64,
                        ..Default::default()
                    },
                );
            }
        }
        for k in &keys {
            let cell = obj.get(k).map(|v| match v {
                Value::String(s) => s.clone(),
                Value::Null => String::new(),
                other => other.to_string(),
            });
            stats.get_mut(k).unwrap().add(cell.as_deref());
        }
        if objs.len() < limit {
            objs.push(obj);
        }
        sampled += 1;
        if sampled >= STATS_ROWS || bytes > STATS_BYTES {
            complete = false;
            break;
        }
    }
    let rows: Vec<Value> = objs
        .iter()
        .map(|o| {
            Value::Array(
                keys.iter()
                    .map(|k| match o.get(k) {
                        Some(Value::String(s)) => clip(s),
                        Some(Value::Null) | None => Value::Null,
                        Some(v) => clip(&v.to_string()),
                    })
                    .collect(),
            )
        })
        .collect();
    let columns: Vec<Value> = keys.iter().map(|k| stats[k].json(k)).collect();
    Ok(
        json!({"columns": columns, "rows": rows, "sampled_rows": sampled, "complete": complete, "parse_errors": errors}),
    )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PreviewParams {
    root: String,
    path: String,
    #[serde(default)]
    limit: Option<usize>,
}

fn format_of(path: &str) -> &'static str {
    let lower = path.to_ascii_lowercase();
    let lower = lower.strip_suffix(".gz").unwrap_or(&lower);
    match lower.rsplit_once('.').map(|(_, e)| e) {
        Some("csv") => "csv",
        Some("tsv" | "tab") => "tsv",
        Some("jsonl" | "ndjson") => "jsonl",
        Some("parquet" | "pq") => "parquet",
        _ => "unknown",
    }
}

async fn preview(ctx: &Arc<Ctx>, p: PreviewParams) -> RpcResult<Value> {
    ctx.require("datasets")?;
    let limit = p.limit.unwrap_or(100).clamp(1, MAX_PREVIEW_ROWS);
    let fmt = format_of(&p.path);
    if fmt == "parquet" {
        let mut v = crate::jobs::query(
            ctx,
            "data",
            "parquet_preview",
            json!({"file_path": {"root": p.root, "path": p.path}, "limit": limit}),
        )
        .await?;
        v["format"] = json!("parquet");
        return Ok(v);
    }
    if fmt == "unknown" {
        return Err(RpcError::new(
            codes::UNSUPPORTED,
            "preview supports .csv, .tsv, .jsonl/.ndjson and .parquet",
        ));
    }
    if p.path.to_ascii_lowercase().ends_with(".gz") {
        return Err(RpcError::new(
            codes::UNSUPPORTED,
            "compressed files cannot be previewed; decompress a sample first",
        ));
    }
    let ctx = ctx.clone();
    tokio::task::spawn_blocking(move || {
        let root = ctx.root(&p.root)?;
        let (res, file, st) = open_regular(root, &p.path)?;
        let mut v = match fmt {
            "csv" => preview_csv(file, b',', limit)?,
            "tsv" => preview_csv(file, b'\t', limit)?,
            _ => preview_jsonl(file, limit)?,
        };
        v["format"] = json!(fmt);
        v["path"] = json!(res.rel);
        v["size"] = json!(st.st_size as u64);
        Ok(v)
    })
    .await
    .map_err(|e| RpcError::internal(e.to_string()))?
}

fn sources(ctx: &Ctx) -> RpcResult<Value> {
    let mut out = Vec::new();
    for root in ctx.roots.iter().filter(|r| !r.writable) {
        let res = resolve(root, "", true, OFlags::RDONLY | OFlags::DIRECTORY)?;
        let mut dir = rustix::fs::Dir::read_from(res.file()?)?;
        let mut names = Vec::new();
        while let Some(Ok(e)) = dir.read() {
            let n = e.file_name().to_string_lossy().into_owned();
            if n != "." && n != ".." {
                names.push(n);
            }
        }
        names.sort();
        for n in names.into_iter().take(500) {
            let Ok(r) = resolve(root, &n, true, OFlags::PATH) else {
                continue;
            };
            let Some(fd) = r.file.as_ref() else { continue };
            let kind = rustix::fs::fstat(fd)
                .map(|s| file_kind(&s))
                .unwrap_or("other");
            let (bytes, files, complete) = if kind == "dir" {
                tree_size(fd.as_fd(), 50_000)
            } else {
                (0, 1, true)
            };
            out.push(json!({"root": root.id, "path": n, "kind": kind, "bytes": bytes, "files": files, "size_complete": complete}));
        }
    }
    Ok(json!({"sources": out}))
}

/// Bounded size of one file or directory under a root.
fn stat(ctx: &Ctx, p: &PathRef) -> RpcResult<Value> {
    let root = ctx.root(&p.root)?;
    // Sized through the fd that confinement opened, not through the path
    // again: a name can stand for something else by the time it is reopened.
    let res = resolve(root, &p.path, true, OFlags::PATH)?;
    let fd = res.file()?;
    let st = rustix::fs::fstat(fd)?;
    let (bytes, files, complete) = match file_kind(&st) {
        "dir" => tree_size(fd.as_fd(), 200_000),
        "file" => (st.st_size as u64, 1, true),
        _ => (0, 0, true),
    };
    Ok(json!({"bytes": bytes, "files": files, "complete": complete}))
}

pub async fn rpc(ctx: &Arc<Ctx>, m: &str, p: Value) -> RpcResult<Reply> {
    match m {
        "data.preview" => Ok(preview(ctx, params(p)?).await?.into()),
        "data.sources" => {
            ctx.require("datasets")?;
            let ctx = ctx.clone();
            Ok(tokio::task::spawn_blocking(move || sources(&ctx))
                .await
                .map_err(|e| RpcError::internal(e.to_string()))??
                .into())
        }
        "data.stat" => {
            let p: PathRef = params(p)?;
            let ctx = ctx.clone();
            Ok(tokio::task::spawn_blocking(move || stat(&ctx, &p))
                .await
                .map_err(|e| RpcError::internal(e.to_string()))??
                .into())
        }
        _ => Err(unknown(m)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn csv_schema_and_stats() {
        let data = "id,score,name,flag\n1,0.5,a,true\n2,1.5,b,false\n3,,\"c, quoted\",true\n";
        let v = preview_csv(data.as_bytes(), b',', 2).unwrap();
        assert_eq!(v["rows"].as_array().unwrap().len(), 2);
        assert_eq!(v["sampled_rows"], 3);
        let cols = v["columns"].as_array().unwrap();
        assert_eq!(cols[0]["type"], "integer");
        assert_eq!(cols[1]["type"], "float");
        assert_eq!(cols[1]["nulls"], 1);
        assert_eq!(cols[1]["mean"], 1.0);
        assert_eq!(cols[2]["type"], "string");
        assert_eq!(cols[3]["type"], "boolean");
    }

    #[test]
    fn jsonl_union_of_keys_and_bad_lines() {
        let data = "{\"a\":1,\"b\":\"x\"}\nnot json\n{\"a\":2,\"c\":[1,2]}\n\n";
        let v = preview_jsonl(data.as_bytes(), 10).unwrap();
        assert_eq!(v["parse_errors"], 1);
        assert_eq!(v["sampled_rows"], 2);
        let names: Vec<&str> = v["columns"]
            .as_array()
            .unwrap()
            .iter()
            .map(|c| c["name"].as_str().unwrap())
            .collect();
        assert_eq!(names, ["a", "b", "c"]);
        assert_eq!(v["columns"][1]["nulls"], 1);
        assert_eq!(v["rows"][1][2], "[1,2]");
    }

    #[test]
    fn large_csv_is_sampled_not_loaded() {
        let mut data = String::from("x\n");
        for i in 0..(STATS_ROWS + 500) {
            data.push_str(&format!("{i}\n"));
        }
        let v = preview_csv(data.as_bytes(), b',', 5).unwrap();
        assert_eq!(v["complete"], false);
        assert_eq!(v["sampled_rows"], STATS_ROWS);
        assert_eq!(v["rows"].as_array().unwrap().len(), 5);
    }
}
