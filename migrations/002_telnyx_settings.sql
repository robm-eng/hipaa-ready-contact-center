create table if not exists telnyx_settings (
  id text primary key,
  connection_id text,
  from_number text,
  agent_endpoint text,
  auto_ring boolean not null default true,
  updated_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
