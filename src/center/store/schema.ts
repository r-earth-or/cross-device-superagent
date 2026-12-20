import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import path from "node:path";

// The DDL is idempotent (IF NOT EXISTS); bumping the version re-runs it so an
// existing database gains new tables. 2: run_progress.
const CURRENT_SCHEMA_VERSION = 2;

export const SCHEMA_DDL = `
CREATE TABLE IF NOT EXISTS workers (
  worker_id TEXT PRIMARY KEY,
  hostname TEXT NOT NULL,
  plugins TEXT NOT NULL,
  protocol_version INTEGER NOT NULL,
  registered_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  journal_epoch TEXT
);
CREATE TABLE IF NOT EXISTS tasks (
  task_id TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  status TEXT NOT NULL,
  summary TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT
);
CREATE TABLE IF NOT EXISTS dispatches (
  dispatch_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  worker_id TEXT,
  claimed_by TEXT,
  plugin_id TEXT NOT NULL,
  goal TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  claimed_at TEXT,
  started_at TEXT,
  finished_at TEXT,
  result_summary TEXT,
  waiting_report_id TEXT,
  brief TEXT,
  resume_binding_id TEXT,
  native_session_id TEXT,
  attachments TEXT,
  reserved_journal_epoch TEXT,
  cancel_requested_at TEXT,
  uncertainty_confirmed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_dispatches_status ON dispatches(status);
CREATE INDEX IF NOT EXISTS idx_dispatches_reconcile ON dispatches(worker_id, created_at)
  WHERE status IN ('claimed', 'started', 'execution_unknown') AND uncertainty_confirmed_at IS NULL;
CREATE TABLE IF NOT EXISTS worker_push_acks (
  dispatch_id TEXT PRIMARY KEY,
  acknowledged_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS bindings (
  binding_id TEXT PRIMARY KEY,
  dispatch_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  harness_session_ref TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bindings_task ON bindings(task_id);
CREATE TABLE IF NOT EXISTS reports (
  binding_id TEXT NOT NULL,
  report_id TEXT NOT NULL,
  harness_session_ref TEXT NOT NULL,
  dispatch_id TEXT,
  task_id TEXT,
  kind TEXT NOT NULL,
  body TEXT NOT NULL,
  received_at TEXT NOT NULL,
  delivery_state TEXT NOT NULL,
  delivered_at TEXT,
  processed_at TEXT,
  delivery_error TEXT,
  PRIMARY KEY(binding_id, report_id)
);
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS device_settings (
  worker_id TEXT PRIMARY KEY,
  display_name TEXT,
  note TEXT,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS project_aliases (
  worker_id TEXT NOT NULL,
  workspace_path TEXT NOT NULL,
  display_name TEXT NOT NULL,
  PRIMARY KEY (worker_id, workspace_path)
);
CREATE TABLE IF NOT EXISTS project_summaries (
  worker_id TEXT NOT NULL,
  workspace_path TEXT NOT NULL,
  state TEXT NOT NULL,
  text TEXT,
  build_id TEXT,
  error TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (worker_id, workspace_path)
);
CREATE TABLE IF NOT EXISTS plugin_overrides (
  worker_id TEXT NOT NULL,
  plugin_id TEXT NOT NULL,
  disabled INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (worker_id, plugin_id)
);
CREATE TABLE IF NOT EXISTS coordination_graphs (
  root_id TEXT PRIMARY KEY,
  graph TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS console_dialogue (
  sequence INTEGER PRIMARY KEY,
  task_id TEXT,
  entry_id TEXT NOT NULL,
  entry TEXT NOT NULL,
  UNIQUE(task_id, entry_id)
);
CREATE INDEX IF NOT EXISTS idx_console_dialogue_task ON console_dialogue(task_id, sequence);
CREATE TABLE IF NOT EXISTS console_requests (
  request_id TEXT PRIMARY KEY,
  payload TEXT NOT NULL,
  task_id TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS coordination_children (
  child_id TEXT PRIMARY KEY,
  root_id TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_coordination_children_root ON coordination_children(root_id);
CREATE TABLE IF NOT EXISTS router_events (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  processed_at TEXT
);
CREATE TABLE IF NOT EXISTS dream_runs (
  run_id TEXT PRIMARY KEY,
  trigger TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  summary TEXT,
  stats TEXT,
  error TEXT,
  before_snapshot TEXT,
  rolled_back_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_dream_runs_started ON dream_runs(started_at DESC);
CREATE TABLE IF NOT EXISTS session_index (
  worker_id TEXT NOT NULL,
  workspace TEXT NOT NULL,
  plugin_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  title TEXT,
  updated_at TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  resumable INTEGER NOT NULL,
  first_seen_at TEXT NOT NULL,
  PRIMARY KEY (worker_id, workspace, plugin_id, session_id)
);
CREATE TABLE IF NOT EXISTS session_sync (
  worker_id TEXT NOT NULL,
  workspace TEXT NOT NULL,
  hash TEXT NOT NULL,
  count INTEGER NOT NULL,
  synced_at TEXT NOT NULL,
  PRIMARY KEY (worker_id, workspace)
);
CREATE TABLE IF NOT EXISTS web_sessions (
  token_hash TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS published_outputs (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  output TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS run_progress (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dispatch_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  seq INTEGER NOT NULL,
  entry TEXT NOT NULL,
  received_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS run_progress_dispatch ON run_progress (dispatch_id, id);
`;

export function openDatabase(stateDir: string): DatabaseSync {
  // mode only applies to directories this call creates; an existing
  // user-specified directory is never chmodded.
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const file = path.join(stateDir, "center.db");
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA busy_timeout = 5000");
  const row = db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
  if (Number(row?.user_version ?? 0) < CURRENT_SCHEMA_VERSION) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(SCHEMA_DDL);
      db.exec(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION}`);
      db.exec("COMMIT");
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // ignore rollback failure
      }
      throw err;
    }
  }
  return db;
}
