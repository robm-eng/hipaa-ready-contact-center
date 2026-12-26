-- Browser softphone presence and relay event dedupe.
-- Small tables that live outside the big runtime snapshot so presence updates
-- never rewrite calls, legs, or config rows. SQLite and Edge SQLDB compatible.
create table if not exists softphone_presence (
  agent_id text primary key,
  active_tab text not null,
  ready integer not null default 0,
  mic text not null default 'none',
  last_seen_at text not null,
  updated_at text not null
);

create table if not exists softphone_relay_events (
  event_id text primary key,
  room text,
  event text not null,
  user_id text,
  occurred_at text,
  received_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
