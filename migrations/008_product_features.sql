-- Phase 3 product feature tables. Every feature is off by default behind a
-- server-side flag (lib/features.mjs). No PHI is required to exercise them.

-- 1. Recording: encrypted media at rest, authenticated playback, retention.
create table if not exists recordings (
  id text primary key,
  call_id text not null,
  status text not null default 'recording' check (status in ('recording', 'paused', 'completed', 'deleted')),
  consent_announced boolean not null default false,
  consent_text text,
  content_type text,
  byte_size integer,
  duration_seconds integer,
  retention_days integer not null default 30,
  media_ciphertext text,
  media_iv text,
  media_tag text,
  created_by text,
  created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  stopped_at text,
  expires_at text,
  deleted_at text,
  deleted_reason text
);

create index if not exists recordings_call_idx on recordings (call_id);
create index if not exists recordings_status_idx on recordings (status);

-- 2. AI assistant sessions and human handoff context (Telnyx-hosted engines only).
create table if not exists ai_sessions (
  id text primary key,
  call_id text,
  assistant_id text not null,
  engine text not null default 'telnyx',
  data_retention boolean not null default false,
  status text not null default 'active' check (status in ('active', 'handoff_requested', 'handed_off', 'ended')),
  context text not null default '{}',
  handoff_queue_id text,
  handoff_agent_id text,
  handoff_summary text,
  created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  handed_off_at text
);

-- 3. Visual IVR builder: draft, validate, simulate, publish, roll back.
create table if not exists ivr_flows (
  id text primary key,
  name text not null,
  phone_number text,
  status text not null default 'draft' check (status in ('draft', 'published')),
  draft_definition text not null,
  published_version integer,
  updated_by text,
  created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

create index if not exists ivr_flows_phone_idx on ivr_flows (phone_number);

create table if not exists ivr_flow_versions (
  id text primary key,
  flow_id text not null references ivr_flows(id) on delete cascade,
  version integer not null,
  definition text not null,
  published_by text,
  published_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- 4. Supervisor monitor / whisper / barge and multi-party conference log.
create table if not exists supervisor_action_log (
  id integer primary key autoincrement,
  call_id text not null,
  supervisor_id text,
  action text not null,
  mode text,
  conference_id text,
  target_call_control_id text,
  note text,
  status text not null default 'active',
  created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ended_at text
);

-- 6. Web chat and email channel threads (PHI use disabled, pending Telnyx confirmation).
create table if not exists channel_threads (
  id text primary key,
  channel text not null check (channel in ('web_chat', 'email')),
  subject text,
  contact_label text,
  contact_address text,
  status text not null default 'open',
  phi_enabled boolean not null default false,
  created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

create table if not exists channel_messages (
  id text primary key,
  thread_id text not null references channel_threads(id) on delete cascade,
  direction text not null,
  body text not null,
  status text not null default 'received',
  created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- Branding configurable instead of a baked-in fictional organization name.
create table if not exists branding_settings (
  id text primary key,
  organization_name text not null default 'Contact Center',
  greeting text,
  updated_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- 2b. Telnyx-hosted AI assistant registry (no PHI in names, tags or prompts).
create table if not exists ai_assistants (
  id text primary key,
  name text not null,
  engine text not null default 'telnyx' check (engine = 'telnyx'),
  telnyx_assistant_id text,
  greeting text,
  instructions text,
  tags text not null default '[]',
  data_retention boolean not null default false,
  status text not null default 'draft' check (status in ('draft', 'active', 'archived')),
  created_by text,
  created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- 9. Onboarding checklist acknowledgements.
create table if not exists onboarding_steps (
  id text primary key,
  completed_by text,
  completed_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- Unified messaging workspace fields.
alter table message_threads add column assigned_to text;
alter table message_threads add column unread_count integer not null default 0;
alter table message_threads add column priority integer not null default 0;
