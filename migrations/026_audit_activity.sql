-- Activity log reads newest first with optional person, action type, date and
-- id cursor filters.
create index if not exists audit_log_user_idx on audit_log (user_id, id desc);
create index if not exists audit_log_action_idx on audit_log (action, id desc);
create index if not exists audit_log_created_id_idx on audit_log (created_at, id desc);
