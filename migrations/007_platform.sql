-- Durable webhook inbox (D2): events are stored, processed, then marked done.
alter table webhook_events add column status text not null default 'processed';
alter table webhook_events add column attempts integer not null default 1;
alter table webhook_events add column error_text text;
alter table webhook_events add column processed_at text;
alter table webhook_events add column payload text;

-- Versioned relational live state (D9).
create table if not exists runtime_state (
  id text primary key,
  version integer not null default 1,
  updated_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

create table if not exists runtime_calls (
  id text primary key,
  state text not null,
  agent_id text,
  queue_id text,
  data text not null,
  updated_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

create table if not exists runtime_legs (
  id text primary key,
  work_item_id text not null,
  data text not null,
  updated_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

create table if not exists runtime_callbacks (
  id text primary key,
  data text not null,
  updated_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

create table if not exists runtime_config (
  id text primary key,
  data text not null,
  updated_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- Per-agent staff phone endpoints (D5).
create table if not exists agent_endpoints (
  agent_id text primary key,
  endpoint_type text not null,
  endpoint_value text not null,
  updated_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- Per-number inbound routing (D12).
create table if not exists number_routes (
  phone_number text primary key,
  label text not null default '',
  greeting text,
  menu_prompt text,
  queue_map text not null default '{"1":"q_intake","2":"q_referral","3":"q_triage"}',
  default_queue text not null default 'q_intake',
  priority integer not null default 0,
  enabled boolean not null default true,
  updated_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- Real users, sessions, audit log and login throttling (D13).
create table if not exists users (
  id text primary key,
  username text not null unique,
  display_name text not null,
  role text not null check (role in ('agent', 'supervisor', 'admin')),
  agent_id text,
  password_hash text not null,
  password_salt text not null,
  active boolean not null default true,
  created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

create table if not exists auth_sessions (
  id text primary key,
  user_id text not null,
  role text not null,
  agent_id text,
  created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at text not null,
  revoked_at text
);

create table if not exists audit_log (
  id integer primary key autoincrement,
  user_id text,
  role text,
  action text not null,
  resource text,
  detail text,
  ip text,
  created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

create table if not exists login_attempts (
  id integer primary key autoincrement,
  username text,
  ip text,
  success boolean not null default false,
  attempted_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- Queue wait experience configuration (D22) and editable routing (D23).
alter table queues add column priority integer not null default 0;
alter table queues add column max_wait_seconds integer;
alter table queues add column overflow_queue_id text;
alter table queues add column hold_message text;
alter table queues add column after_hours_message text;
alter table queues add column business_hours text;

create index if not exists runtime_legs_work_item_idx on runtime_legs (work_item_id);
create index if not exists audit_log_created_idx on audit_log (created_at desc);
create index if not exists login_attempts_lookup_idx on login_attempts (username, attempted_at desc);
create index if not exists auth_sessions_user_idx on auth_sessions (user_id);
