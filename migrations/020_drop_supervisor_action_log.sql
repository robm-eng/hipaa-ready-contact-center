-- Retire the old supervisor action log; supervision sessions live on the call now.
drop table if exists supervisor_action_log;
