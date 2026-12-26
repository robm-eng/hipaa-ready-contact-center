-- Temporary AI test runs. One row per run. While a run is open the app may use
-- the two known test numbers; `data` holds the counted calls and the staff
-- phones to put back when the run ends.
create table if not exists test_runs (
  id text primary key,
  started_at text not null,
  expires_at text not null,
  ended_at text,
  ended_reason text,
  max_calls integer not null,
  data text not null default '{}'
);
