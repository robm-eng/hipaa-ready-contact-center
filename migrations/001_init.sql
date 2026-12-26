create table if not exists app_keys (
  name text primary key,
  value text not null,
  created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

create table if not exists agents (
  id text primary key,
  display_name text not null,
  role_label text not null,
  skills text not null default '[]',
  status text not null default 'Offline',
  endpoint_type text not null default 'pstn',
  endpoint_value text not null,
  sip_endpoint text,
  pstn_endpoint text,
  updated_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

create table if not exists queues (
  id text primary key,
  name text not null,
  skill text not null,
  description text not null
);

create table if not exists acd_work_items (
  id text primary key,
  direction text not null,
  state text not null,
  queue_id text,
  agent_id text,
  skill text,
  caller_label text,
  caller_number text,
  destination_number text,
  reason text,
  muted boolean not null default false,
  held boolean not null default false,
  disposition text,
  wrap_notes text,
  created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ended_at text
);

create table if not exists acd_legs (
  id text primary key,
  work_item_id text not null references acd_work_items(id),
  leg_role text not null,
  endpoint_type text,
  endpoint_value text,
  call_control_id text,
  state text not null,
  created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

create table if not exists webhook_events (
  event_id text primary key,
  source text not null,
  event_type text not null,
  received_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

create table if not exists referral_faxes (
  id text primary key,
  fax_id text unique,
  status text not null,
  direction text not null default 'inbound',
  from_number text,
  to_number text,
  page_count integer,
  failure_reason text,
  document_label text,
  assigned_to text,
  review_status text not null default 'unreviewed',
  media_ciphertext text,
  media_iv text,
  media_tag text,
  media_content_type text,
  email_transit boolean not null default false check (email_transit = false),
  received_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

create table if not exists app_snapshot (
  id text primary key,
  payload text not null,
  updated_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

create index if not exists acd_legs_work_item_idx on acd_legs (work_item_id);
create index if not exists acd_legs_call_control_idx on acd_legs (call_control_id);
create index if not exists referral_faxes_received_idx on referral_faxes (received_at desc);
