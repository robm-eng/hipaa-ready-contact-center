-- Center record store: one row per record key, one version row for the whole
-- store. A turn writes only the records it changed, plus a guarded version
-- bump, in one transaction (see lib/center/store.mjs).
create table if not exists center_records (
  key text primary key,
  value text not null,
  updated_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

create table if not exists center_version (
  id text primary key,
  version integer not null default 0,
  updated_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

insert or ignore into center_version (id, version) values ('main', 0);
