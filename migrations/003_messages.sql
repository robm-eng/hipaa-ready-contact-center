create table if not exists message_threads (
  id text primary key,
  kind text not null default 'clinician',
  title text not null,
  clinician_id text,
  patient_id text,
  contact_number text,
  from_number text,
  created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

create table if not exists messages (
  id text primary key,
  thread_id text not null references message_threads(id) on delete cascade,
  direction text not null,
  body text not null,
  status text not null default 'queued',
  category text,
  provider_message_id text,
  created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

create index if not exists messages_thread_idx on messages (thread_id, created_at);
create index if not exists message_threads_kind_idx on message_threads (kind);
create index if not exists messages_provider_idx on messages (provider_message_id);
