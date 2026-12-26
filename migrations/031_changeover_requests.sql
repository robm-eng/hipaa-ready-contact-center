-- Secretless changeover requests. The releaser writes one open row through
-- the signed-in Telnyx CLI; the hosted Center checks it during due work only.
create table if not exists changeover_requests (
  id text primary key,
  kind text not null check (kind in ('import', 'export', 'check')),
  created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  state text not null default 'open',
  count integer,
  hash text,
  error text,
  finished_at text
);

create index if not exists changeover_requests_open_idx
  on changeover_requests (state, created_at);
