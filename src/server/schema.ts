/**
 * Schema definition for the board database.
 *
 * The SQL here is the *baseline* (migration `0001_baseline`). Later changes are
 * expressed as additional migrations in `migrations.ts` so that `up` and `down`
 * can be verified, instead of ad-hoc `ALTER TABLE` calls at startup.
 */

export const BASELINE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  id                   TEXT PRIMARY KEY,
  key                  TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name                 TEXT NOT NULL,
  repo_path            TEXT NOT NULL,
  orca_repo_id         TEXT,
  orca_host_id         TEXT NOT NULL DEFAULT 'local',
  orca_environment     TEXT,
  default_base_branch  TEXT NOT NULL DEFAULT 'main',
  default_agent        TEXT NOT NULL DEFAULT 'codex',
  prompt_template_id   TEXT,
  concurrency          INTEGER NOT NULL DEFAULT 2,
  auto_dispatch        INTEGER NOT NULL DEFAULT 1,
  state                TEXT NOT NULL DEFAULT 'active',
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id                   TEXT PRIMARY KEY,
  project_id           TEXT NOT NULL REFERENCES projects(id),
  seq                  INTEGER NOT NULL,
  title                TEXT NOT NULL,
  description          TEXT NOT NULL DEFAULT '',
  status               TEXT NOT NULL DEFAULT 'backlog',
  priority             INTEGER NOT NULL DEFAULT 2,
  position             REAL NOT NULL,
  attention            INTEGER NOT NULL DEFAULT 0,
  unverified           INTEGER NOT NULL DEFAULT 0,
  assignee_kind        TEXT,
  assignee_ref         TEXT,
  source_kind          TEXT NOT NULL DEFAULT 'ui',
  source_external_id   TEXT,
  source_url           TEXT,
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL,
  UNIQUE (project_id, seq)
);
CREATE INDEX IF NOT EXISTS tasks_board_idx ON tasks(project_id, status, position);

CREATE TABLE IF NOT EXISTS task_labels (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  label   TEXT NOT NULL,
  PRIMARY KEY (task_id, label)
);

CREATE TABLE IF NOT EXISTS comments (
  id          TEXT PRIMARY KEY,
  task_id     TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  author_kind TEXT NOT NULL,
  author_ref  TEXT,
  body        TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS comments_task_idx ON comments(task_id, created_at);

CREATE TABLE IF NOT EXISTS activity (
  id           TEXT PRIMARY KEY,
  task_id      TEXT REFERENCES tasks(id) ON DELETE CASCADE,
  project_id   TEXT,
  kind         TEXT NOT NULL,
  actor        TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS activity_task_idx ON activity(task_id, created_at);

CREATE TABLE IF NOT EXISTS runs (
  id               TEXT PRIMARY KEY,
  task_id          TEXT NOT NULL REFERENCES tasks(id),
  project_id       TEXT NOT NULL REFERENCES projects(id),
  state            TEXT NOT NULL,
  agent            TEXT NOT NULL,
  workspace_id     TEXT,
  worktree_path    TEXT,
  branch           TEXT,
  agent_handle     TEXT,
  operation_id     TEXT,
  result_source    TEXT,
  started_at       INTEGER,
  finished_at      INTEGER,
  last_signal_at   INTEGER,
  next_poll_at     INTEGER,
  poll_lease_until INTEGER,
  last_poll_error  TEXT,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS runs_active_idx ON runs(state, next_poll_at);
CREATE UNIQUE INDEX IF NOT EXISTS runs_one_active_per_task
  ON runs(task_id) WHERE state IN ('queued','dispatching','running','blocked');

CREATE TABLE IF NOT EXISTS external_links (
  id             TEXT PRIMARY KEY,
  task_id        TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  provider       TEXT NOT NULL,
  external_id    TEXT NOT NULL,
  url            TEXT,
  last_synced_at INTEGER,
  UNIQUE (provider, external_id)
);

CREATE TABLE IF NOT EXISTS prompt_templates (
  id         TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id),
  name       TEXT NOT NULL,
  body       TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
`

/** Removes every board table. Used by the `down` path of the baseline migration. */
export const DROP_ALL_SQL = `
DROP TABLE IF EXISTS task_labels;
DROP TABLE IF EXISTS comments;
DROP TABLE IF EXISTS activity;
DROP TABLE IF EXISTS runs;
DROP TABLE IF EXISTS external_links;
DROP TABLE IF EXISTS prompt_templates;
DROP TABLE IF EXISTS tasks;
DROP TABLE IF EXISTS projects;
DROP TABLE IF EXISTS meta;
`
