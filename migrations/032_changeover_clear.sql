-- Way back clear request: accept the 'clear' kind and store how many records
-- were removed. SQLite cannot alter a check constraint, so rebuild the table
-- and keep every existing request row.
create table if not exists changeover_requests_new (
  id text primary key,
  kind text not null check (kind in ('import', 'export', 'check', 'clear')),
  created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  state text not null default 'open',
  count integer,
  removed integer,
  hash text,
  error text,
  finished_at text
);

insert into changeover_requests_new (id, kind, created_at, state, count, hash, error, finished_at)
  select id, kind, created_at, state, count, hash, error, finished_at from changeover_requests;

drop table changeover_requests;

alter table changeover_requests_new rename to changeover_requests;

create index if not exists changeover_requests_open_idx
  on changeover_requests (state, created_at);
