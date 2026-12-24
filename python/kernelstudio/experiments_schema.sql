-- KernelStudio experiment tracking schema, version 1.
--
-- Single source of truth shared by the Python writer
-- (kernelstudio.experiments) and the Rust reader (ks-runtime experiments.rs,
-- which embeds this file). Writers in separate processes coordinate through
-- SQLite's own locking (WAL mode + busy timeout); no network endpoint is used.
-- Any incompatible change must bump user_version and add a migration.

CREATE TABLE IF NOT EXISTS experiments (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    created_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY,
    experiment_id INTEGER NOT NULL REFERENCES experiments(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    status TEXT NOT NULL,                -- running | completed | failed | killed
    started_at REAL NOT NULL,
    finished_at REAL,
    params TEXT NOT NULL DEFAULT '{}',   -- JSON object
    env TEXT NOT NULL DEFAULT '{}',      -- JSON object: python, platform, accelerators, packages
    git TEXT NOT NULL DEFAULT '{}',      -- JSON object: commit, branch, dirty, remote
    tags TEXT NOT NULL DEFAULT '{}',     -- JSON object
    pid INTEGER,
    heartbeat REAL
);
CREATE INDEX IF NOT EXISTS runs_by_experiment ON runs(experiment_id, started_at);

CREATE TABLE IF NOT EXISTS metrics (
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    step INTEGER NOT NULL,
    value REAL NOT NULL,
    ts REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS metrics_by_run_key_step ON metrics(run_id, key, step);

CREATE TABLE IF NOT EXISTS artifacts (
    id INTEGER PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,                  -- artifact | checkpoint | model | dataset
    name TEXT NOT NULL,
    uri TEXT NOT NULL,
    revision TEXT,
    size INTEGER,
    meta TEXT NOT NULL DEFAULT '{}',
    ts REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS artifacts_by_run ON artifacts(run_id);

PRAGMA user_version = 1;
