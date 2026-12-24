//! Resource monitor.
//!
//! Measurements are cgroup-aware: in a container, the host's /proc/stat and
//! /proc/meminfo describe the whole machine, not the notebook's allocation,
//! so CPU and memory come from the session's cgroup (v2, then v1) and fall
//! back to host-wide figures only when no cgroup data exists.
//!
//! Sampling only runs while a client is subscribed, at a client-chosen
//! interval (>= 1 s); history is a bounded ring. GPU metrics come from
//! `nvidia-smi` when present and are cached for a few seconds.

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{Value, json};

use crate::error::RpcResult;
use crate::proc::{now_ms, scan_proc};
use crate::server::{Ctx, Reply, params, unknown};
use crate::util;

const HISTORY: usize = 600;
const GPU_TTL: Duration = Duration::from_secs(3);

#[derive(Debug, Clone, PartialEq)]
pub enum Cgroup {
    V2(PathBuf),
    V1 {
        cpu: Option<PathBuf>,
        cpuacct: Option<PathBuf>,
        memory: Option<PathBuf>,
    },
    None,
}

fn read_trim(p: &Path) -> Option<String> {
    std::fs::read_to_string(p)
        .ok()
        .map(|s| s.trim().to_string())
}

fn read_u64(p: &Path) -> Option<u64> {
    read_trim(p)?.parse().ok()
}

/// Find the cgroup directories for this process. `base` is normally
/// `/sys/fs/cgroup`; tests pass a fixture tree.
pub fn detect_cgroup(base: &Path, self_cgroup: &str) -> Cgroup {
    let pick = |mount: PathBuf, sub: &str| -> Option<PathBuf> {
        let full = mount.join(sub.trim_start_matches('/'));
        if full.is_dir() {
            Some(full)
        } else if mount.is_dir() {
            // Inside a cgroup namespace the listed path may not exist; the
            // mount root is then our cgroup.
            Some(mount)
        } else {
            None
        }
    };
    if base.join("cgroup.controllers").exists()
        && let Some(line) = self_cgroup.lines().find(|l| l.starts_with("0::"))
        && let Some(p) = pick(base.to_path_buf(), &line[3..])
    {
        return Cgroup::V2(p);
    }
    let (mut cpu, mut cpuacct, mut memory) = (None, None, None);
    for line in self_cgroup.lines() {
        let mut parts = line.splitn(3, ':');
        let (_, ctrls, path) = (
            parts.next(),
            parts.next().unwrap_or(""),
            parts.next().unwrap_or("/"),
        );
        let ctrl: Vec<&str> = ctrls.split(',').collect();
        let mount = |names: &[&str]| -> Option<PathBuf> {
            names
                .iter()
                .map(|n| base.join(n))
                .find(|p| p.is_dir())
                .and_then(|m| pick(m, path))
        };
        if ctrl.contains(&"cpu") {
            cpu = mount(&["cpu,cpuacct", "cpu", "cpuacct,cpu"]);
        }
        if ctrl.contains(&"cpuacct") {
            cpuacct = mount(&["cpu,cpuacct", "cpuacct", "cpuacct,cpu"]);
        }
        if ctrl.contains(&"memory") {
            memory = mount(&["memory"]);
        }
    }
    if cpu.is_some() || memory.is_some() {
        Cgroup::V1 {
            cpu,
            cpuacct,
            memory,
        }
    } else {
        Cgroup::None
    }
}

/// CPUs the cgroup quota allows, if limited.
pub fn cpu_quota(cg: &Cgroup) -> Option<f64> {
    match cg {
        Cgroup::V2(p) => {
            let s = read_trim(&p.join("cpu.max"))?;
            let mut it = s.split_whitespace();
            let (q, per) = (it.next()?, it.next()?.parse::<f64>().ok()?);
            if q == "max" {
                None
            } else {
                Some(q.parse::<f64>().ok()? / per)
            }
        }
        Cgroup::V1 { cpu: Some(p), .. } => {
            let q: i64 = read_trim(&p.join("cpu.cfs_quota_us"))?.parse().ok()?;
            let per: f64 = read_trim(&p.join("cpu.cfs_period_us"))?.parse().ok()?;
            if q <= 0 { None } else { Some(q as f64 / per) }
        }
        _ => None,
    }
}

/// Cumulative CPU time of the cgroup in microseconds.
pub fn cpu_usage_us(cg: &Cgroup) -> Option<u64> {
    match cg {
        Cgroup::V2(p) => read_trim(&p.join("cpu.stat"))?.lines().find_map(|l| {
            l.strip_prefix("usage_usec ")
                .and_then(|v| v.trim().parse().ok())
        }),
        Cgroup::V1 {
            cpuacct: Some(p), ..
        } => read_u64(&p.join("cpuacct.usage")).map(|ns| ns / 1000),
        _ => None,
    }
}

fn stat_field(text: &str, key: &str) -> Option<u64> {
    text.lines().find_map(|l| {
        let mut it = l.split_whitespace();
        (it.next()? == key)
            .then(|| it.next()?.parse().ok())
            .flatten()
    })
}

/// (working-set bytes, limit bytes) for the cgroup. Working set excludes
/// inactive page cache, matching what the OOM killer effectively sees.
pub fn memory(cg: &Cgroup) -> Option<(u64, Option<u64>)> {
    match cg {
        Cgroup::V2(p) => {
            let cur = read_u64(&p.join("memory.current"))?;
            let inactive = read_trim(&p.join("memory.stat"))
                .and_then(|s| stat_field(&s, "inactive_file"))
                .unwrap_or(0);
            let limit = read_trim(&p.join("memory.max")).and_then(|s| s.parse().ok());
            Some((cur.saturating_sub(inactive), limit))
        }
        Cgroup::V1 {
            memory: Some(p), ..
        } => {
            let cur = read_u64(&p.join("memory.usage_in_bytes"))?;
            let inactive = read_trim(&p.join("memory.stat"))
                .and_then(|s| stat_field(&s, "total_inactive_file"))
                .unwrap_or(0);
            let limit = read_u64(&p.join("memory.limit_in_bytes")).filter(|l| *l < (1u64 << 60));
            Some((cur.saturating_sub(inactive), limit))
        }
        _ => None,
    }
}

fn meminfo() -> (u64, u64) {
    let s = std::fs::read_to_string("/proc/meminfo").unwrap_or_default();
    let kb = |k: &str| stat_field(&s, k).unwrap_or(0) * 1024;
    (kb("MemTotal:"), kb("MemAvailable:"))
}

/// (busy, total) jiffies from the host's aggregate CPU line.
fn host_cpu() -> Option<(u64, u64)> {
    let s = std::fs::read_to_string("/proc/stat").ok()?;
    let line = s.lines().next()?;
    let v: Vec<u64> = line
        .split_whitespace()
        .skip(1)
        .filter_map(|x| x.parse().ok())
        .collect();
    let total: u64 = v.iter().take(8).sum();
    let idle = v.get(3)? + v.get(4).unwrap_or(&0);
    Some((total - idle, total))
}

pub fn parse_nvidia_smi(out: &str) -> Vec<Value> {
    out.lines()
        .filter_map(|l| {
            let f: Vec<&str> = l.split(',').map(str::trim).collect();
            if f.len() < 5 {
                return None;
            }
            let num = |s: &str| s.parse::<f64>().ok();
            Some(json!({
                "index": f[0].parse::<u32>().ok(), "name": f[1],
                "utilization": num(f[2]),
                "memory_used": num(f[3]).map(|m| (m * 1048576.0) as u64),
                "memory_total": num(f[4]).map(|m| (m * 1048576.0) as u64),
                "temperature": f.get(5).and_then(|s| num(s)),
                "power_w": f.get(6).and_then(|s| num(s)),
            }))
        })
        .collect()
}

struct State {
    history: VecDeque<Value>,
    subscribed: bool,
    interval: Duration,
    task: bool,
    prev_cpu: Option<(u64, Instant)>,
    prev_host: Option<(u64, u64)>,
    gpu: Option<(Instant, Value)>,
}

pub struct Resources {
    state: Mutex<State>,
    cgroup: Cgroup,
}

impl Resources {
    pub fn new() -> Self {
        let own = std::fs::read_to_string("/proc/self/cgroup").unwrap_or_default();
        Resources {
            state: Mutex::new(State {
                history: VecDeque::new(),
                subscribed: false,
                interval: Duration::from_secs(2),
                task: false,
                prev_cpu: None,
                prev_host: None,
                gpu: None,
            }),
            cgroup: detect_cgroup(Path::new("/sys/fs/cgroup"), &own),
        }
    }
}

fn accelerator_hint() -> Option<&'static str> {
    if std::env::var_os("TPU_NAME").is_some()
        || std::env::var_os("COLAB_TPU_ADDR").is_some()
        || Path::new("/dev/accel0").exists()
    {
        Some("TPU")
    } else {
        None
    }
}

async fn gpu(ctx: &Ctx) -> Value {
    if let Some((at, v)) = ctx.res.state.lock().unwrap().gpu.clone()
        && at.elapsed() < GPU_TTL
    {
        return v;
    }
    let mut cmd = util::command("nvidia-smi");
    cmd.args([
        "--query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw",
        "--format=csv,noheader,nounits",
    ]);
    let v = match util::run(cmd, Duration::from_secs(3), 64 * 1024, None).await {
        Ok(c) if c.ok() => json!({"available": true, "devices": parse_nvidia_smi(&c.stdout_str())}),
        Ok(c) => {
            json!({"available": false, "reason": format!("nvidia-smi failed: {}", c.stderr_str())})
        }
        Err(_) => match accelerator_hint() {
            Some(a) => {
                json!({"available": false, "accelerator": a, "reason": format!("{a} detected; utilization metrics are not supported")})
            }
            None => {
                json!({"available": false, "reason": "No NVIDIA GPU detected (nvidia-smi not found). CPU-only mode."})
            }
        },
    };
    ctx.res.state.lock().unwrap().gpu = Some((Instant::now(), v.clone()));
    v
}

pub async fn sample(ctx: &Arc<Ctx>) -> Value {
    let cg = &ctx.res.cgroup;
    let cores = std::thread::available_parallelism()
        .map(|n| n.get() as f64)
        .unwrap_or(1.0);
    let quota = cpu_quota(cg);
    let alloc = quota.map(|q| q.min(cores)).unwrap_or(cores);
    let now = Instant::now();
    let (cpu_percent, cores_used, cpu_source) = match cpu_usage_us(cg) {
        Some(us) => {
            let mut st = ctx.res.state.lock().unwrap();
            let r = match st.prev_cpu {
                Some((u0, t0)) if us >= u0 => {
                    let used =
                        (us - u0) as f64 / 1e6 / now.duration_since(t0).as_secs_f64().max(1e-3);
                    (Some(used / alloc * 100.0), Some(used))
                }
                _ => (None, None),
            };
            st.prev_cpu = Some((us, now));
            (r.0, r.1, "cgroup")
        }
        None => {
            let mut st = ctx.res.state.lock().unwrap();
            let r = match (host_cpu(), st.prev_host) {
                (Some((b, t)), Some((b0, t0))) if t > t0 => {
                    let f = (b - b0) as f64 / (t - t0) as f64;
                    (Some(f * 100.0), Some(f * cores))
                }
                _ => (None, None),
            };
            st.prev_host = host_cpu();
            (r.0, r.1, "host")
        }
    };
    let (host_total, host_avail) = meminfo();
    let (mem_used, mem_limit, mem_source) = match memory(cg) {
        Some((used, limit)) => (
            used,
            limit.map(|l| l.min(host_total)).unwrap_or(host_total),
            "cgroup",
        ),
        None => (host_total.saturating_sub(host_avail), host_total, "host"),
    };
    let disks: Vec<Value> = ctx
        .roots
        .iter()
        .filter_map(|r| {
            let v = rustix::fs::fstatvfs(r.fd()).ok()?;
            Some(json!({"root": r.id, "label": r.label, "total": v.f_blocks * v.f_frsize, "free": v.f_bavail * v.f_frsize}))
        })
        .collect();
    let ctx2 = ctx.clone();
    let procs = tokio::task::spawn_blocking(move || ctx2.procs.snapshot(&scan_proc()))
        .await
        .unwrap_or_default();
    let running: Vec<&Value> = procs.iter().filter(|p| p["state"] == "running").collect();
    let mut top: Vec<Value> = running.iter().map(|p| (*p).clone()).collect();
    top.sort_by(|a, b| {
        b["cpu_percent"]
            .as_f64()
            .partial_cmp(&a["cpu_percent"].as_f64())
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    top.truncate(8);
    let round = |x: Option<f64>| x.map(|v| (v * 10.0).round() / 10.0);
    json!({
        "ts": now_ms(),
        "cpu": {"percent": round(cpu_percent), "cores_used": round(cores_used), "allocation": alloc,
                "quota": quota, "visible_cores": cores, "source": cpu_source},
        "memory": {"used": mem_used, "limit": mem_limit, "percent": round(Some(mem_used as f64 / mem_limit.max(1) as f64 * 100.0)),
                   "source": mem_source},
        "gpu": gpu(ctx).await,
        "disk": disks,
        "managed": {
            "count": running.len(),
            "cpu_percent": round(Some(running.iter().filter_map(|p| p["cpu_percent"].as_f64()).sum())),
            "rss_bytes": running.iter().filter_map(|p| p["rss_bytes"].as_u64()).sum::<u64>(),
            "top": top,
        },
    })
}

fn cgroup_json(cg: &Cgroup) -> Value {
    match cg {
        Cgroup::V2(p) => json!({"version": 2, "path": p}),
        Cgroup::V1 { .. } => json!({"version": 1}),
        Cgroup::None => json!({"version": null}),
    }
}

fn start_sampler(ctx: &Arc<Ctx>) {
    {
        let mut st = ctx.res.state.lock().unwrap();
        if st.task {
            return;
        }
        st.task = true;
    }
    let weak = Arc::downgrade(ctx);
    tokio::spawn(async move {
        loop {
            let Some(ctx) = weak.upgrade() else { return };
            let interval = {
                let mut st = ctx.res.state.lock().unwrap();
                if !st.subscribed || ctx.is_stopping() {
                    st.task = false;
                    return;
                }
                st.interval
            };
            let s = sample(&ctx).await;
            {
                let mut st = ctx.res.state.lock().unwrap();
                st.history.push_back(s.clone());
                while st.history.len() > HISTORY {
                    st.history.pop_front();
                }
            }
            ctx.out.event("res.sample", s).await;
            drop(ctx);
            tokio::time::sleep(interval).await;
        }
    });
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SubscribeParams {
    #[serde(default)]
    interval_ms: Option<u64>,
}

pub async fn rpc(ctx: &Arc<Ctx>, m: &str, p: Value) -> RpcResult<Reply> {
    match m {
        "res.snapshot" => {
            let s = sample(ctx).await;
            Ok(json!({"sample": s, "cgroup": cgroup_json(&ctx.res.cgroup)}).into())
        }
        "res.subscribe" => {
            let p: SubscribeParams = params(p)?;
            let history: Vec<Value> = {
                let mut st = ctx.res.state.lock().unwrap();
                st.subscribed = true;
                st.interval =
                    Duration::from_millis(p.interval_ms.unwrap_or(2000).clamp(1000, 60_000));
                st.history.iter().cloned().collect()
            };
            start_sampler(ctx);
            Ok(json!({"history": history, "cgroup": cgroup_json(&ctx.res.cgroup)}).into())
        }
        "res.unsubscribe" => {
            ctx.res.state.lock().unwrap().subscribed = false;
            Ok(json!({}).into())
        }
        _ => Err(unknown(m)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(p: &Path, s: &str) {
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, s).unwrap();
    }

    #[test]
    fn cgroup_v2_limits() {
        let t = tempfile::tempdir().unwrap();
        let b = t.path();
        write(&b.join("cgroup.controllers"), "cpu memory");
        write(&b.join("cpu.max"), "400000 100000");
        write(&b.join("cpu.stat"), "usage_usec 123456\nuser_usec 1\n");
        write(&b.join("memory.current"), "3000");
        write(&b.join("memory.stat"), "anon 1\ninactive_file 1000\n");
        write(&b.join("memory.max"), "8000");
        let cg = detect_cgroup(b, "0::/\n");
        assert_eq!(cg, Cgroup::V2(b.to_path_buf()));
        assert_eq!(cpu_quota(&cg), Some(4.0));
        assert_eq!(cpu_usage_us(&cg), Some(123456));
        assert_eq!(memory(&cg), Some((2000, Some(8000))));
        write(&b.join("cpu.max"), "max 100000");
        write(&b.join("memory.max"), "max");
        assert_eq!(cpu_quota(&cg), None);
        assert_eq!(memory(&cg), Some((2000, None)));
    }

    #[test]
    fn cgroup_v1_limits() {
        let t = tempfile::tempdir().unwrap();
        let b = t.path();
        write(&b.join("cpu,cpuacct/cpu.cfs_quota_us"), "200000");
        write(&b.join("cpu,cpuacct/cpu.cfs_period_us"), "100000");
        write(&b.join("cpu,cpuacct/cpuacct.usage"), "5000000");
        write(&b.join("memory/memory.usage_in_bytes"), "500");
        write(
            &b.join("memory/memory.limit_in_bytes"),
            "9223372036854771712",
        );
        write(&b.join("memory/memory.stat"), "total_inactive_file 100\n");
        let cg = detect_cgroup(b, "4:cpu,cpuacct:/docker/abc\n7:memory:/docker/abc\n");
        assert!(matches!(cg, Cgroup::V1 { .. }));
        assert_eq!(cpu_quota(&cg), Some(2.0));
        assert_eq!(cpu_usage_us(&cg), Some(5000));
        assert_eq!(memory(&cg), Some((400, None)));
    }

    #[test]
    fn no_cgroup_falls_back() {
        let t = tempfile::tempdir().unwrap();
        assert_eq!(detect_cgroup(t.path(), ""), Cgroup::None);
        assert_eq!(cpu_quota(&Cgroup::None), None);
    }

    #[test]
    fn parses_nvidia_smi() {
        let out =
            "0, Tesla T4, 37, 1024, 15360, 61, 29.5\n1, Tesla T4, [N/A], 0, 15360, 40, [N/A]\n";
        let v = parse_nvidia_smi(out);
        assert_eq!(v.len(), 2);
        assert_eq!(v[0]["name"], "Tesla T4");
        assert_eq!(v[0]["utilization"], 37.0);
        assert_eq!(v[0]["memory_total"], 15360u64 * 1048576);
        assert!(v[1]["utilization"].is_null());
    }
}
