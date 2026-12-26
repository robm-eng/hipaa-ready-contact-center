-- Working-time shift rows drained from Center history records. shift_key is
-- the exact-once key shared by the pending history:shift:<n> row and shift_log.
create table if not exists shift_log (
  shift_key text primary key,
  agent_id text not null,
  at text not null,
  working boolean not null,
  written_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

create index if not exists shift_log_at_idx on shift_log (at);
create index if not exists shift_log_agent_at_idx on shift_log (agent_id, at);

-- Compact report facts (lib/history/facts.mjs) saved with each call row so
-- reports never read call_data or legs for a whole period.
alter table call_history add column facts text;
create index if not exists call_history_ended_call_idx
  on call_history (ended_at, call_id);
