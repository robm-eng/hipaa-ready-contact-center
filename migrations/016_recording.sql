-- Call recording metadata and settings. Small rows only: state, bucket paths,
-- times, expiry and who deleted. Never audio, never transcript text, never
-- links/keys. The old 008 recordings table stays unused.
create table if not exists call_recordings (
  id text primary key,
  call_id text not null unique,
  status text not null default 'starting'
    check (status in ('starting', 'recording', 'paused', 'completed', 'failed', 'deleted')),
  command_id text not null,
  client_state text not null,
  failure_reason text,
  call_control_id text,
  recording_id text,
  call_leg_id text,
  call_session_id text,
  bucket_path text,
  transcript_path text,
  transcript_status text not null default 'none'
    check (transcript_status in ('none', 'pending', 'ready', 'failed')),
  transcript_wanted integer not null default 0,
  byte_size integer,
  duration_seconds integer,
  transcription_engine text,
  transcript_error text,
  retention_days integer not null default 30,
  started_at text,
  ended_at text,
  call_ended_at text,
  paused_hold integer not null default 0,
  paused_manual integer not null default 0,
  created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at text,
  deleted_at text,
  deleted_by text,
  delete_reason text,
  file_deleted integer not null default 0,
  telnyx_deleted integer not null default 0,
  claimed_until text
);

create index if not exists call_recordings_status_idx on call_recordings (status);
create index if not exists call_recordings_expires_idx on call_recordings (expires_at);

create table if not exists recording_settings (
  id text primary key,
  record_calls integer not null default 0,
  notice_enabled integer not null default 0,
  notice_text text not null default 'This call may be recorded for quality and service.',
  transcripts_enabled integer not null default 0,
  retention_days integer not null default 30,
  transcribe_engine text not null default 'deepgram/nova-3-medical',
  updated_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_by text
);
