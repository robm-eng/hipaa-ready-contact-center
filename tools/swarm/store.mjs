import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

const SCHEMA = `
create table if not exists meta (
  key text primary key,
  value text
);

create table if not exists tasks (
  id text primary key,
  title text not null,
  description text,
  track text not null default 'A',
  priority integer not null default 5,
  kind text not null default 'code',
  status text not null default 'queued',
  write_scope text not null default '[]',
  resources text not null default '[]',
  author_model text,
  reviewer_model text,
  max_attempts integer not null default 3,
  steps_limit integer not null default 40,
  time_limit_sec integer not null default 900,
  token_limit integer not null default 80000,
  failure_count integer not null default 0,
  requires_rca integer not null default 0,
  rca text,
  approach text,
  goal text,
  acceptance text,
  commit_sha text,
  evidence_ref text,
  blocked_reason text,
  created_at text not null,
  updated_at text not null,
  completed_at text
);

create table if not exists task_dependencies (
  task_id text not null,
  depends_on text not null,
  primary key (task_id, depends_on)
);

create table if not exists workers (
  id text primary key,
  agent text not null,
  model text not null,
  kind text not null default 'worker',
  is_writer integer not null default 0,
  pid integer,
  session_id text,
  task_id text,
  status text not null default 'idle',
  current_action text,
  started_at text,
  ended_at text,
  last_heartbeat_at text,
  exit_code integer,
  error_text text
);

create table if not exists attempts (
  id integer primary key autoincrement,
  task_id text not null,
  attempt_no integer not null,
  worker_id text not null,
  agent text,
  model text,
  status text not null default 'running',
  started_at text not null,
  ended_at text,
  session_id text,
  pid integer,
  branch text,
  worktree text,
  port integer,
  log_path text,
  approach text,
  result_summary text,
  error_text text,
  tokens_in integer not null default 0,
  tokens_out integer not null default 0,
  cost_usd real not null default 0
);

create table if not exists leases (
  id text primary key,
  task_id text not null,
  worker_id text not null,
  attempt_id integer,
  acquired_at text not null,
  heartbeat_at text not null,
  expires_at text not null,
  status text not null default 'active'
);

create table if not exists locks (
  resource text not null,
  task_id text not null,
  worker_id text not null,
  mode text not null default 'exclusive',
  acquired_at text not null,
  expires_at text not null,
  primary key (resource, worker_id)
);

create table if not exists evidence (
  id integer primary key autoincrement,
  task_id text,
  resource text not null,
  test_id text not null,
  status text not null,
  type text not null default 'unit',
  commit_sha text,
  config_fingerprint text,
  environment text,
  tested_at text not null,
  expected text,
  actual text,
  evidence_path text,
  cleanup_status text default 'not_applicable',
  notes text,
  reviewer_model text,
  author_model text,
  reviewer_verdict text
);

create table if not exists coverage (
  id integer primary key autoincrement,
  resource_type text not null,
  resource text not null,
  label text,
  phone_number text,
  agent_id text,
  test_id text not null default 'inventory',
  status text not null default 'NOT_TESTED',
  commit_sha text,
  config_fingerprint text,
  environment text,
  tested_at text,
  expected text,
  actual text,
  evidence_path text,
  cleanup_status text default 'not_applicable',
  type text default 'static',
  notes text,
  reason text,
  updated_at text not null,
  unique(resource, test_id)
);

create table if not exists test_resources (
  id text primary key,
  run_id text,
  task_id text,
  resource_type text not null,
  resource_id text not null,
  status text not null default 'allocated',
  details text,
  created_at text not null,
  updated_at text not null
);

create table if not exists restore_journal (
  id integer primary key autoincrement,
  run_id text not null,
  resource_type text not null,
  resource_id text not null,
  original_config text,
  intended_config text,
  changed_resources text,
  status text not null default 'pending',
  conflict integer not null default 0,
  conflict_note text,
  created_at text not null,
  completed_at text
);

create table if not exists decisions (
  id integer primary key autoincrement,
  task_id text,
  role text not null,
  decision text not null,
  rationale text,
  created_at text not null
);

create table if not exists usage (
  id integer primary key autoincrement,
  task_id text,
  worker_id text,
  attempt_id integer,
  agent text,
  model text,
  tokens_in integer not null default 0,
  tokens_out integer not null default 0,
  cost_usd real not null default 0,
  estimated integer not null default 1,
  recorded_at text not null
);

create table if not exists audit_log (
  id integer primary key autoincrement,
  actor text not null,
  event_type text not null,
  task_id text,
  detail text,
  created_at text not null
);

create index if not exists tasks_status_idx on tasks(status, priority, created_at);
create index if not exists attempts_task_idx on attempts(task_id);
create index if not exists leases_worker_idx on leases(worker_id, status);
create index if not exists coverage_resource_idx on coverage(resource);
create index if not exists audit_created_idx on audit_log(created_at);
`;

export function nowIso(now = Date.now()) {
  return new Date(now).toISOString();
}

export class SwarmStore {
  constructor(dbPath, options = {}) {
    if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });
    this.dbPath = dbPath;
    this.readOnly = Boolean(options.readOnly);
    this.db = this.readOnly ? new DatabaseSync(dbPath, { readOnly: true }) : new DatabaseSync(dbPath);
    if (this.readOnly) {
      this.db.exec("PRAGMA query_only = ON");
      this.db.exec("PRAGMA busy_timeout = 5000");
    } else {
      this.db.exec("PRAGMA journal_mode = WAL");
      this.db.exec("PRAGMA busy_timeout = 5000");
      this.db.exec("PRAGMA foreign_keys = ON");
      this.db.exec(SCHEMA);
      this.now = options.now || (() => Date.now());
      this.defaultMeta = {
        state: "active",
        pause_reason: "",
        started_at: nowIso(this.now()),
        cycles: "0",
        last_circuit_check: "",
        circuit_open: "0",
      };
      for (const [key, value] of Object.entries(this.defaultMeta)) {
        if (!this.getMeta(key) && this.getMeta(key) !== "") {
          this.setMeta(key, value);
        }
      }
    }
    this.now = options.now || (() => Date.now());
  }

  close() {
    try {
      this.db.close();
    } catch {
      // ignore
    }
  }

  tx(fn) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore
      }
      throw error;
    }
  }

  getMeta(key) {
    const row = this.db.prepare("select value from meta where key = ?").get(key);
    return row?.value;
  }

  setMeta(key, value) {
    this.db
      .prepare("insert into meta (key, value) values (?, ?) on conflict(key) do update set value = excluded.value")
      .run(key, String(value ?? ""));
  }

  audit(actor, eventType, taskId = null, detail = null) {
    this.db
      .prepare("insert into audit_log (actor, event_type, task_id, detail, created_at) values (?, ?, ?, ?, ?)")
      .run(actor, eventType, taskId, detail == null ? null : String(detail), nowIso(this.now()));
  }

  insertTask(task) {
    const now = nowIso(this.now());
    this.db
      .prepare(
        `insert into tasks (
          id, title, description, track, priority, kind, status, write_scope, resources,
          author_model, reviewer_model, max_attempts, steps_limit, time_limit_sec, token_limit,
          goal, acceptance, created_at, updated_at
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        on conflict(id) do nothing`,
      )
      .run(
        task.id,
        task.title,
        task.description ?? "",
        task.track ?? "A",
        task.priority ?? 5,
        task.kind ?? "code",
        task.status ?? "queued",
        JSON.stringify(task.write_scope ?? []),
        JSON.stringify(task.resources ?? []),
        task.author_model ?? null,
        task.reviewer_model ?? null,
        task.max_attempts ?? 3,
        task.steps_limit ?? 40,
        task.time_limit_sec ?? 900,
        task.token_limit ?? 80_000,
        task.goal ?? null,
        task.acceptance ?? null,
        now,
        now,
      );
  }

  addDependency(taskId, dependsOn) {
    this.db
      .prepare("insert or ignore into task_dependencies (task_id, depends_on) values (?, ?)")
      .run(taskId, dependsOn);
  }

  dependenciesOf(taskId) {
    return this.db
      .prepare("select depends_on from task_dependencies where task_id = ? order by depends_on")
      .all(taskId)
      .map((row) => row.depends_on);
  }

  listTasks(filter = {}) {
    let sql = "select * from tasks";
    const params = [];
    if (filter.status) {
      sql += " where status = ?";
      params.push(filter.status);
    }
    sql += " order by priority asc, created_at asc, id asc";
    return this.db.prepare(sql).all(...params).map((row) => this.shapeTask(row));
  }

  shapeTask(row) {
    return {
      ...row,
      write_scope: safeJson(row.write_scope, []),
      resources: safeJson(row.resources, []),
      requires_rca: Boolean(row.requires_rca),
      dependencies: this.dependenciesOf(row.id),
    };
  }

  getTask(taskId) {
    const row = this.db.prepare("select * from tasks where id = ?").get(taskId);
    return row ? this.shapeTask(row) : null;
  }

  updateTask(taskId, patch) {
    const allowed = [
      "status",
      "priority",
      "title",
      "description",
      "rca",
      "approach",
      "goal",
      "acceptance",
      "commit_sha",
      "evidence_ref",
      "blocked_reason",
      "reviewer_model",
      "author_model",
      "failure_count",
      "requires_rca",
      "completed_at",
    ];
    const keys = Object.keys(patch).filter((key) => allowed.includes(key));
    if (keys.length === 0) return;
    const values = keys.map((key) => {
      const val = patch[key];
      if (typeof val === "boolean") return val ? 1 : 0;
      return val;
    });
    const setSql = [...keys.map((key) => `${key} = ?`), "updated_at = ?"].join(", ");
    this.db
      .prepare(`update tasks set ${setSql} where id = ?`)
      .run(...values, nowIso(this.now()), taskId);
  }

  listWorkers(filter = {}) {
    let sql = "select * from workers";
    const params = [];
    if (filter.status) {
      sql += " where status = ?";
      params.push(filter.status);
    }
    sql += " order by started_at desc";
    return this.db.prepare(sql).all(...params).map((row) => ({
      ...row,
      is_writer: Boolean(row.is_writer),
    }));
  }

  getWorker(workerId) {
    const row = this.db.prepare("select * from workers where id = ?").get(workerId);
    return row ? { ...row, is_writer: Boolean(row.is_writer) } : null;
  }

  listAttempts(taskId = null) {
    if (taskId) {
      return this.db.prepare("select * from attempts where task_id = ? order by id asc").all(taskId);
    }
    return this.db.prepare("select * from attempts order by id asc").all();
  }

  listLeases(activeOnly = false) {
    if (activeOnly) {
      return this.db.prepare("select * from leases where status = 'active' order by acquired_at").all();
    }
    return this.db.prepare("select * from leases order by acquired_at desc").all();
  }

  listLocks() {
    return this.db.prepare("select * from locks order by resource").all();
  }

  listEvidence(filter = {}) {
    let sql = "select * from evidence";
    const where = [];
    const params = [];
    if (filter.task_id) {
      where.push("task_id = ?");
      params.push(filter.task_id);
    }
    if (filter.resource) {
      where.push("resource = ?");
      params.push(filter.resource);
    }
    if (filter.status) {
      where.push("status = ?");
      params.push(filter.status);
    }
    if (where.length) sql += " where " + where.join(" and ");
    sql += " order by id desc";
    return this.db.prepare(sql).all(...params);
  }

  listCoverage(filter = {}) {
    let sql = "select * from coverage";
    const where = [];
    const params = [];
    if (filter.resource_type) {
      where.push("resource_type = ?");
      params.push(filter.resource_type);
    }
    if (filter.status) {
      where.push("status = ?");
      params.push(filter.status);
    }
    if (where.length) sql += " where " + where.join(" and ");
    sql += " order by resource_type asc, resource asc, test_id asc";
    return this.db.prepare(sql).all(...params);
  }

  listUsage() {
    return this.db.prepare("select * from usage order by id asc").all();
  }

  listDecisions() {
    return this.db.prepare("select * from decisions order by id asc").all();
  }

  listAudit(limit = 200) {
    return this.db.prepare("select * from audit_log order by id desc limit ?").all(limit);
  }

  listRestoreJournal() {
    return this.db.prepare("select * from restore_journal order by id asc").all();
  }

  listTestResources() {
    return this.db.prepare("select * from test_resources order by created_at asc").all();
  }
}

function safeJson(text, fallback) {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}
