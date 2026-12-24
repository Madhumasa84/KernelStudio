//! Experiment tracking: queries, comparisons and exports over the SQLite
//! database written by the Python `Experiment` API.

use std::path::PathBuf;
use std::sync::Arc;

use ks_protocol::codes;
use rusqlite::{Connection, OpenFlags, OptionalExtension, params as sql};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::error::{RpcError, RpcResult};
use crate::server::{Ctx, PathRef, Reply, params, unknown};

/// The shared schema (also shipped in the Python package).
pub const SCHEMA: &str = include_str!("../../../python/kernelstudio/experiments_schema.sql");
pub const SCHEMA_VERSION: i64 = 1;
const MAX_RUNS: usize = 1000;
const MAX_SERIES_RUNS: usize = 20;

pub fn db_path(ctx: &Ctx) -> PathBuf {
    ctx.cfg.data_dir.join("experiments.db")
}

/// Open the database if it exists. Readers never create it.
pub fn open(ctx: &Ctx) -> RpcResult<Option<Connection>> {
    let p = db_path(ctx);
    if !p.exists() {
        return Ok(None);
    }
    let c = Connection::open_with_flags(
        &p,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    c.busy_timeout(std::time::Duration::from_secs(5))?;
    let v: i64 = c.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if v > SCHEMA_VERSION {
        return Err(RpcError::new(
            codes::UNSUPPORTED,
            format!(
                "experiment database schema v{v} is newer than this runtime (v{SCHEMA_VERSION})"
            ),
        )
        .hint("Upgrade kernelstudio."));
    }
    if v == 0 {
        return Ok(None);
    }
    Ok(Some(c))
}

fn parse_json(s: Option<String>) -> Value {
    s.and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_else(|| json!({}))
}

fn pid_alive(pid: Option<i64>) -> bool {
    pid.is_some_and(|p| std::path::Path::new(&format!("/proc/{p}")).exists())
}

fn list(c: &Connection) -> RpcResult<Value> {
    let mut st = c.prepare(
        "SELECT e.id, e.name, e.created_at, COUNT(r.id), MAX(r.started_at)
         FROM experiments e LEFT JOIN runs r ON r.experiment_id = e.id
         GROUP BY e.id ORDER BY COALESCE(MAX(r.started_at), e.created_at) DESC",
    )?;
    let rows = st.query_map([], |r| {
        Ok(json!({"id": r.get::<_, i64>(0)?, "name": r.get::<_, String>(1)?, "created_at": r.get::<_, f64>(2)?,
                  "runs": r.get::<_, i64>(3)?, "last_run": r.get::<_, Option<f64>>(4)?}))
    })?;
    Ok(json!({"experiments": rows.collect::<Result<Vec<_>, _>>()?}))
}

fn metric_summary(c: &Connection, run: &str) -> RpcResult<Value> {
    let mut st = c.prepare(
        "SELECT key, COUNT(*), MIN(value), MAX(value),
                (SELECT value FROM metrics m2 WHERE m2.run_id = m.run_id AND m2.key = m.key ORDER BY step DESC, ts DESC LIMIT 1),
                MAX(step)
         FROM metrics m WHERE run_id = ?1 GROUP BY key ORDER BY key",
    )?;
    let rows = st.query_map([run], |r| {
        Ok((
            r.get::<_, String>(0)?,
            json!({"count": r.get::<_, i64>(1)?, "min": r.get::<_, f64>(2)?, "max": r.get::<_, f64>(3)?,
                   "last": r.get::<_, f64>(4)?, "last_step": r.get::<_, i64>(5)?}),
        ))
    })?;
    let mut m = serde_json::Map::new();
    for r in rows {
        let (k, v) = r?;
        m.insert(k, v);
    }
    Ok(Value::Object(m))
}

fn runs(c: &Connection, experiment: Option<&str>) -> RpcResult<Value> {
    let sql = "SELECT r.id, r.name, e.name, r.status, r.started_at, r.finished_at, r.params, r.env, r.git, r.tags, r.pid, r.heartbeat
               FROM runs r JOIN experiments e ON e.id = r.experiment_id
               WHERE (?1 IS NULL OR e.name = ?1) ORDER BY r.started_at DESC LIMIT ?2";
    let mut st = c.prepare(sql)?;
    let rows: Vec<(Value, String)> = st
        .query_map(sql![experiment, MAX_RUNS as i64], |r| {
            let id: String = r.get(0)?;
            let status: String = r.get(3)?;
            let pid: Option<i64> = r.get(10)?;
            // A "running" run whose process is gone was interrupted.
            let status = if status == "running" && !pid_alive(pid) { "interrupted".to_string() } else { status };
            Ok((
                json!({"id": id, "name": r.get::<_, String>(1)?, "experiment": r.get::<_, String>(2)?, "status": status,
                       "started_at": r.get::<_, f64>(4)?, "finished_at": r.get::<_, Option<f64>>(5)?,
                       "params": parse_json(r.get(6)?), "env": parse_json(r.get(7)?), "git": parse_json(r.get(8)?),
                       "tags": parse_json(r.get(9)?), "heartbeat": r.get::<_, Option<f64>>(11)?}),
                id,
            ))
        })?
        .collect::<Result<_, _>>()?;
    let mut out = Vec::new();
    for (mut v, id) in rows {
        v["metrics"] = metric_summary(c, &id)?;
        out.push(v);
    }
    Ok(json!({"runs": out}))
}

/// Downsample to at most `max` points, keeping each bucket's min and max so
/// spikes survive.
pub fn downsample(steps: &[i64], values: &[f64], max: usize) -> (Vec<i64>, Vec<f64>) {
    let n = steps.len();
    if n <= max || max < 4 {
        return (steps.to_vec(), values.to_vec());
    }
    let buckets = max / 2;
    let (mut s, mut v) = (Vec::with_capacity(max), Vec::with_capacity(max));
    for b in 0..buckets {
        let (lo, hi) = (
            b * n / buckets,
            ((b + 1) * n / buckets).max(b * n / buckets + 1),
        );
        let slice = &values[lo..hi];
        let (mut imin, mut imax) = (lo, lo);
        for (i, x) in slice.iter().enumerate() {
            if *x < values[imin] {
                imin = lo + i;
            }
            if *x > values[imax] {
                imax = lo + i;
            }
        }
        for i in if imin <= imax {
            [imin, imax]
        } else {
            [imax, imin]
        } {
            if s.last() != Some(&steps[i]) {
                s.push(steps[i]);
                v.push(values[i]);
            }
        }
    }
    if s.last() != steps.last() {
        s.push(steps[n - 1]);
        v.push(values[n - 1]);
    }
    (s, v)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct MetricsParams {
    run_ids: Vec<String>,
    #[serde(default)]
    keys: Option<Vec<String>>,
    #[serde(default)]
    max_points: Option<usize>,
}

fn metrics(c: &Connection, p: MetricsParams) -> RpcResult<Value> {
    if p.run_ids.is_empty() || p.run_ids.len() > MAX_SERIES_RUNS {
        return Err(RpcError::bad_request(format!(
            "select 1-{MAX_SERIES_RUNS} runs"
        )));
    }
    let max = p.max_points.unwrap_or(1000).clamp(10, 10_000);
    let mut series = Vec::new();
    for run in &p.run_ids {
        let keys: Vec<String> = match &p.keys {
            Some(k) => k.clone(),
            None => {
                let mut st =
                    c.prepare("SELECT DISTINCT key FROM metrics WHERE run_id = ?1 ORDER BY key")?;
                st.query_map([run], |r| r.get(0))?
                    .collect::<Result<_, _>>()?
            }
        };
        for key in keys.iter().take(100) {
            let mut st = c.prepare(
                "SELECT step, value FROM metrics WHERE run_id = ?1 AND key = ?2 ORDER BY step, ts",
            )?;
            let pts: Vec<(i64, f64)> = st
                .query_map(sql![run, key], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<Result<_, _>>()?;
            let (steps, values): (Vec<i64>, Vec<f64>) = pts.into_iter().unzip();
            let total = steps.len();
            let (steps, values) = downsample(&steps, &values, max);
            series.push(json!({"run_id": run, "key": key, "steps": steps, "values": values, "points": total}));
        }
    }
    Ok(json!({"series": series}))
}

fn artifacts(c: &Connection, run: &str) -> RpcResult<Value> {
    let mut st = c.prepare("SELECT kind, name, uri, revision, size, meta, ts FROM artifacts WHERE run_id = ?1 ORDER BY ts")?;
    let rows = st.query_map([run], |r| {
        Ok(json!({"kind": r.get::<_, String>(0)?, "name": r.get::<_, String>(1)?, "uri": r.get::<_, String>(2)?,
                  "revision": r.get::<_, Option<String>>(3)?, "size": r.get::<_, Option<i64>>(4)?,
                  "meta": parse_json(r.get(5)?), "ts": r.get::<_, f64>(6)?}))
    })?;
    Ok(json!({"artifacts": rows.collect::<Result<Vec<_>, _>>()?}))
}

/// Model and dataset references recorded by runs (for workspace manifests).
pub fn references(ctx: &Ctx) -> Value {
    let Ok(Some(c)) = open(ctx) else {
        return json!([]);
    };
    let Ok(mut st) = c.prepare(
        "SELECT DISTINCT kind, name, uri, revision FROM artifacts WHERE kind IN ('model', 'dataset') ORDER BY kind, name",
    ) else {
        return json!([]);
    };
    let rows = st.query_map([], |r| {
        Ok(json!({"kind": r.get::<_, String>(0)?, "name": r.get::<_, String>(1)?, "uri": r.get::<_, String>(2)?,
                  "revision": r.get::<_, Option<String>>(3)?}))
    });
    match rows {
        Ok(rows) => Value::Array(rows.filter_map(Result::ok).collect()),
        Err(_) => json!([]),
    }
}

fn csv_field(s: &str) -> String {
    if s.contains([',', '"', '\n', '\r']) {
        format!("\"{}\"", s.replace('"', "\"\""))
    } else {
        s.to_string()
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ExportParams {
    #[serde(default)]
    run_ids: Option<Vec<String>>,
    #[serde(default)]
    experiment: Option<String>,
    format: String,
    dest: PathRef,
    #[serde(default)]
    overwrite: bool,
}

fn export(ctx: &Ctx, c: &Connection, p: ExportParams) -> RpcResult<Value> {
    let all = runs(c, p.experiment.as_deref())?;
    let selected: Vec<Value> = all["runs"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|r| {
            p.run_ids
                .as_ref()
                .is_none_or(|ids| ids.iter().any(|i| r["id"] == *i))
        })
        .cloned()
        .collect();
    let mut pts =
        c.prepare("SELECT key, step, value, ts FROM metrics WHERE run_id = ?1 ORDER BY key, step")?;
    let data = match p.format.as_str() {
        "csv" => {
            let mut out = String::from("experiment,run_id,run_name,status,key,step,value,ts\n");
            for r in &selected {
                let id = r["id"].as_str().unwrap_or_default();
                let rows = pts.query_map([id], |x| {
                    Ok((
                        x.get::<_, String>(0)?,
                        x.get::<_, i64>(1)?,
                        x.get::<_, f64>(2)?,
                        x.get::<_, f64>(3)?,
                    ))
                })?;
                for row in rows {
                    let (k, s, v, t) = row?;
                    out.push_str(&format!(
                        "{},{},{},{},{},{s},{v},{t}\n",
                        csv_field(r["experiment"].as_str().unwrap_or("")),
                        csv_field(id),
                        csv_field(r["name"].as_str().unwrap_or("")),
                        csv_field(r["status"].as_str().unwrap_or("")),
                        csv_field(&k),
                    ));
                }
            }
            out.into_bytes()
        }
        "json" => {
            let mut runs_out = Vec::new();
            for r in &selected {
                let id = r["id"].as_str().unwrap_or_default();
                let mut run = r.clone();
                let rows = pts.query_map([id], |x| Ok(json!({"key": x.get::<_, String>(0)?, "step": x.get::<_, i64>(1)?, "value": x.get::<_, f64>(2)?, "ts": x.get::<_, f64>(3)?})))?;
                run["points"] = Value::Array(rows.collect::<Result<_, _>>()?);
                run["artifacts"] = artifacts(c, id)?["artifacts"].clone();
                runs_out.push(run);
            }
            serde_json::to_vec_pretty(
                &json!({"format": "kernelstudio-experiments", "version": 1, "runs": runs_out}),
            )?
        }
        f => {
            return Err(RpcError::bad_request(format!(
                "unknown format {f:?}; use csv or json"
            )));
        }
    };
    let root = ctx.root(&p.dest.root)?;
    let w = crate::fs::write_atomic(root, &p.dest.path, &data, None, p.overwrite, true)?;
    Ok(json!({"path": w.rel, "size": w.size, "runs": selected.len()}))
}

/// A parsed `exp.*` request. Parameters are validated before the database is
/// opened, so a malformed request fails the same way whether or not any run
/// has been recorded yet.
enum Req {
    List,
    Runs(Option<String>),
    Metrics(MetricsParams),
    Artifacts(String),
    Export(ExportParams),
    DeleteRun(String),
}

fn parse(m: &str, p: Value) -> RpcResult<Req> {
    #[derive(Deserialize, Default)]
    #[serde(deny_unknown_fields)]
    struct Empty {}
    #[derive(Deserialize, Default)]
    #[serde(deny_unknown_fields)]
    struct RunsP {
        #[serde(default)]
        experiment: Option<String>,
    }
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct RunP {
        run_id: String,
    }
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct DeleteP {
        run_id: String,
        #[serde(default)]
        confirm: bool,
    }
    Ok(match m {
        "exp.list" => {
            let _: Empty = params(p)?;
            Req::List
        }
        "exp.runs" => Req::Runs(params::<RunsP>(p)?.experiment),
        "exp.metrics" => Req::Metrics(params(p)?),
        "exp.artifacts" => Req::Artifacts(params::<RunP>(p)?.run_id),
        "exp.export" => Req::Export(params(p)?),
        "exp.delete_run" => {
            let p: DeleteP = params(p)?;
            if !p.confirm {
                return Err(RpcError::confirm("deleting a run and its metrics"));
            }
            Req::DeleteRun(p.run_id)
        }
        _ => return Err(unknown(m)),
    })
}

pub async fn rpc(ctx: &Arc<Ctx>, m: &str, p: Value) -> RpcResult<Reply> {
    ctx.require("experiments")?;
    let req = parse(m, p)?;
    let ctx = ctx.clone();
    tokio::task::spawn_blocking(move || -> RpcResult<Reply> {
        let Some(c) = open(&ctx)? else {
            return Ok(match req {
                Req::List => json!({"experiments": [], "db": db_path(&ctx)}),
                Req::Runs(_) => json!({"runs": []}),
                Req::Metrics(_) => json!({"series": []}),
                Req::Artifacts(_) => json!({"artifacts": []}),
                Req::Export(_) | Req::DeleteRun(_) => {
                    return Err(RpcError::not_found("no experiments have been recorded yet"));
                }
            }
            .into());
        };
        let v = match req {
            Req::List => {
                let mut v = list(&c)?;
                v["db"] = json!(db_path(&ctx));
                v
            }
            Req::Runs(experiment) => runs(&c, experiment.as_deref())?,
            Req::Metrics(p) => metrics(&c, p)?,
            Req::Artifacts(run) => artifacts(&c, &run)?,
            Req::Export(p) => export(&ctx, &c, p)?,
            Req::DeleteRun(run) => {
                let exists: Option<String> = c
                    .query_row("SELECT id FROM runs WHERE id = ?1", [&run], |r| r.get(0))
                    .optional()?;
                if exists.is_none() {
                    return Err(RpcError::not_found("unknown run"));
                }
                let tx = c.unchecked_transaction()?;
                tx.execute("DELETE FROM metrics WHERE run_id = ?1", [&run])?;
                tx.execute("DELETE FROM artifacts WHERE run_id = ?1", [&run])?;
                tx.execute("DELETE FROM runs WHERE id = ?1", [&run])?;
                tx.commit()?;
                json!({"deleted": run})
            }
        };
        Ok(v.into())
    })
    .await
    .map_err(|e| RpcError::internal(e.to_string()))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn schema_applies_and_queries_work() {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(SCHEMA).unwrap();
        let v: i64 = c
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .unwrap();
        assert_eq!(v, SCHEMA_VERSION);
        c.execute(
            "INSERT INTO experiments(name, created_at) VALUES ('rl', 1.0)",
            [],
        )
        .unwrap();
        c.execute("INSERT INTO runs(id, experiment_id, name, status, started_at, params) VALUES ('r1', 1, 'first', 'completed', 2.0, '{\"lr\": 0.1}')", []).unwrap();
        for s in 0..10 {
            c.execute(
                "INSERT INTO metrics VALUES ('r1', 'loss', ?1, ?2, 3.0)",
                sql![s, 1.0 / (s as f64 + 1.0)],
            )
            .unwrap();
        }
        let r = runs(&c, Some("rl")).unwrap();
        assert_eq!(r["runs"][0]["params"]["lr"], 0.1);
        assert_eq!(r["runs"][0]["metrics"]["loss"]["count"], 10);
        assert_eq!(r["runs"][0]["metrics"]["loss"]["last"], 0.1);
        let m = metrics(
            &c,
            MetricsParams {
                run_ids: vec!["r1".into()],
                keys: None,
                max_points: None,
            },
        )
        .unwrap();
        assert_eq!(m["series"][0]["steps"].as_array().unwrap().len(), 10);
        assert_eq!(list(&c).unwrap()["experiments"][0]["runs"], 1);
    }

    #[test]
    fn downsample_keeps_extremes_and_last() {
        let steps: Vec<i64> = (0..10_000).collect();
        let mut values: Vec<f64> = steps.iter().map(|s| (*s as f64).sin()).collect();
        values[5000] = 100.0;
        let (s, v) = downsample(&steps, &values, 200);
        assert!(s.len() <= 202);
        assert!(v.contains(&100.0));
        assert_eq!(*s.last().unwrap(), 9999);
        assert!(s.windows(2).all(|w| w[0] < w[1]));
    }

    #[test]
    fn csv_escaping() {
        assert_eq!(csv_field("a,b"), "\"a,b\"");
        assert_eq!(csv_field("say \"hi\""), "\"say \"\"hi\"\"\"");
        assert_eq!(csv_field("plain"), "plain");
    }
}
