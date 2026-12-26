-- clear-event-copies.sql
-- One-time clearing of webhook_events event copies. Only webhook_events is changed.
--
-- Run the BEFORE checks, then run each BATCH statement repeatedly until it
-- reports 0 changes (500 rows per batch), then run the AFTER checks. VACUUM is
-- optional and only returns freed file pages after the batches finish.
--
-- The handled event types below match HANDLED_VOICE_EVENTS in
-- lib/center/webhooks.mjs, HANDLED_FAX_EVENTS in lib/faxes.mjs and
-- HANDLED_MESSAGING_EVENTS in lib/messages.mjs.
-- Rows of any other type are never acted on by the site and are deleted.
-- Failed/pending rows keep their text (payload) so they can be debugged; only
-- finished (done/processed) rows have payload cleared.

-- BEFORE: copy counts and sizes (run before changing anything).
select 'webhook_events_total' as check_name, count(*) as value from webhook_events;
select 'finished_with_payload' as check_name, count(*) as value
  from webhook_events
  where status in ('done', 'processed') and payload is not null;
select 'payload_bytes' as check_name,
       coalesce(sum(length(cast(payload as blob))), 0) as value
  from webhook_events;
select 'never_used_type_rows' as check_name, count(*) as value
  from webhook_events
  where not (
    (source = 'voice' and event_type in (
      'call.initiated',
      'call.answered',
      'call.machine.detection.ended',
      'call.machine.premium.detection.ended',
      'call.bridged',
      'call.speak.ended',
      'call.hangup',
      'call.dtmf.received',
      'call.gather.ended',
      'streaming.started',
      'streaming.failed'
    ))
    or (source = 'fax' and event_type in (
      'fax.queued',
      'fax.delivered',
      'fax.failed',
      'fax.received'
    ))
    or (source = 'messaging' and event_type in (
      'message.received',
      'message.sent',
      'message.delivered',
      'message.failed',
      'message.finalized'
    ))
  );
select 'failed_or_pending_rows' as check_name, count(*) as value
  from webhook_events
  where status not in ('done', 'processed');
pragma integrity_check;
select 'page_count' as check_name, page_count as value from pragma_page_count;
select 'page_size' as check_name, page_size as value from pragma_page_size;

-- BATCH 1 (repeat until 0 changes):
-- Clear the stored event text on finished rows in batches of 500.
update webhook_events
set payload = null
where event_id in (
  select event_id from webhook_events
  where status in ('done', 'processed') and payload is not null
  limit 500
);

-- BATCH 2 (repeat until 0 changes):
-- Delete rows of event types the site never acts on, in batches of 500.
delete from webhook_events
where event_id in (
  select event_id from webhook_events
  where not (
    (source = 'voice' and event_type in (
      'call.initiated',
      'call.answered',
      'call.machine.detection.ended',
      'call.machine.premium.detection.ended',
      'call.bridged',
      'call.speak.ended',
      'call.hangup',
      'call.dtmf.received',
      'call.gather.ended',
      'streaming.started',
      'streaming.failed'
    ))
    or (source = 'fax' and event_type in (
      'fax.queued',
      'fax.delivered',
      'fax.failed',
      'fax.received'
    ))
    or (source = 'messaging' and event_type in (
      'message.received',
      'message.sent',
      'message.delivered',
      'message.failed',
      'message.finalized'
    ))
  )
  limit 500
);

-- Optional after the batches finish (cannot run inside a transaction).
vacuum;

-- AFTER: run the same checks again. Expected on the live copy:
--   finished_with_payload = 0, payload_bytes = 0,
--   never_used_type_rows = 0, integrity_check = ok.
select 'webhook_events_total' as check_name, count(*) as value from webhook_events;
select 'finished_with_payload' as check_name, count(*) as value
  from webhook_events
  where status in ('done', 'processed') and payload is not null;
select 'payload_bytes' as check_name,
       coalesce(sum(length(cast(payload as blob))), 0) as value
  from webhook_events;
select 'never_used_type_rows' as check_name, count(*) as value
  from webhook_events
  where not (
    (source = 'voice' and event_type in (
      'call.initiated',
      'call.answered',
      'call.machine.detection.ended',
      'call.machine.premium.detection.ended',
      'call.bridged',
      'call.speak.ended',
      'call.hangup',
      'call.dtmf.received',
      'call.gather.ended',
      'streaming.started',
      'streaming.failed'
    ))
    or (source = 'fax' and event_type in (
      'fax.queued',
      'fax.delivered',
      'fax.failed',
      'fax.received'
    ))
    or (source = 'messaging' and event_type in (
      'message.received',
      'message.sent',
      'message.delivered',
      'message.failed',
      'message.finalized'
    ))
  );
select 'failed_or_pending_rows' as check_name, count(*) as value
  from webhook_events
  where status not in ('done', 'processed');
pragma integrity_check;
select 'page_count' as check_name, page_count as value from pragma_page_count;
select 'page_size' as check_name, page_size as value from pragma_page_size;
