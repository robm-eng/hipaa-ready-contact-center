-- Audit rows drained from Center history records. audit_key is the exact-once
-- key shared by the pending history:<id> row and the audit_log row.
alter table audit_log add column audit_key text;

create unique index if not exists audit_log_audit_key_idx on audit_log (audit_key);
