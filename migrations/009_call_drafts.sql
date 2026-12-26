-- Server-side call note drafts so refreshing the page does not lose notes.
-- Rows are deleted when the call is disposed and purged by retention.
create table if not exists call_drafts (
  call_id text not null,
  agent_id text not null,
  notes text not null default '',
  outcome text,
  updated_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  primary key (call_id, agent_id)
);
