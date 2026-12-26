-- Finished call history. A pending history:<callId> Center row is written here
-- at least once (keyed by call id), read back, and only then removed from the
-- Center. The older runtime tables stay untouched so rollback still works.
create table if not exists call_history (
  call_id text primary key,
  finished_at integer not null,
  created_at text,
  ended_at text,
  caller_number text,
  caller_label text,
  contact_id text,
  queue_id text,
  agent_id text,
  direction text,
  state text,
  disposition text,
  call_data text not null,
  written_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

create table if not exists call_history_legs (
  leg_id text primary key,
  call_id text not null,
  leg_data text not null,
  written_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

create index if not exists call_history_created_at_idx on call_history (created_at);
create index if not exists call_history_contact_idx on call_history (contact_id);
create index if not exists call_history_agent_idx on call_history (agent_id);
create index if not exists call_history_queue_idx on call_history (queue_id);
create index if not exists call_history_legs_call_idx on call_history_legs (call_id);
