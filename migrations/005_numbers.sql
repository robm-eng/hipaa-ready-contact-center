-- Fictional number inventory and porting tracker. This table is a demo tracker only;
-- no code path submits a real port order.
create table if not exists number_inventory (
  id text primary key,
  phone_number text not null unique,
  current_carrier text not null,
  use text not null check (use in ('fax', 'voice', 'sms')),
  target_application text not null,
  checklist_loa boolean not null default false,
  checklist_billing_match boolean not null default false,
  checklist_requested_date boolean not null default false,
  checklist_post_port_test boolean not null default false,
  created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  constraint number_inventory_fax_target check (
    use <> 'fax' or lower(target_application) like '%fax application%'
  )
);

create index if not exists number_inventory_use_idx on number_inventory (use);
