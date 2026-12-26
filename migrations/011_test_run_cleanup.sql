-- Cleanup/retry columns for temporary AI test runs. Kept in a separate
-- migration so databases that already recorded 010_test_runs.sql receive them.
alter table test_runs add column cleanup_done_at text;
alter table test_runs add column open_slot integer;

-- At most one open run. Closed runs have open_slot null, which SQLite allows
-- more than once.
create unique index if not exists test_runs_one_open on test_runs (open_slot);
