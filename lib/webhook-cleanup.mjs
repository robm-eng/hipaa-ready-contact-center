import { batchSql, sql } from "./db.mjs";
import { logger } from "./logger.mjs";

// Event rows only exist to spot repeats, count attempts and keep failed event
// text for debugging. Telnyx finishes retrying a webhook in seconds, not days:
// Call Control allows at most 5 retries with a total retry delay of 60 s and a
// 30 s timeout per attempt; Messaging retries once immediately and then drops
// the webhook. Finished rows can therefore be removed after 3 days; failed
// rows stay 30.
const WEBHOOK_EVENT_RETENTION_MS = 3 * 86400 * 1000;
const WEBHOOK_EVENT_FAILED_RETENTION_MS = 30 * 86400 * 1000;
export const WEBHOOK_EVENT_CLEANUP_BATCH = 500;
export const WEBHOOK_EVENT_CLEANUP_INTERVAL_MS = 5 * 60 * 1000;

async function hasActiveCall(app) {
  const state = await app.ask("state", { viewer: { role: "admin" }, light: true });
  return (state.snapshot?.calls ?? []).some(
    (call) => !["ended", "transferred"].includes(call.state),
  );
}

// Deletes at most `batchSize` expired rows per status class in one small
// atomic batch. Safe when two copies of the site run it at once: both issue
// the same idempotent deletes and SQLite serializes them. Skips while a call
// is active so cleanup can never delay a call.
export async function pruneWebhookEvents(
  now = Date.now(),
  { maxBatches = 1, batchSize = WEBHOOK_EVENT_CLEANUP_BATCH, waitMs = 0, app = null } = {},
) {
  let current = app;
  if (!current) {
    const { ensureApp } = await import("./center/app.mjs");
    current = await ensureApp();
  }
  const doneCutoff = new Date(now - WEBHOOK_EVENT_RETENTION_MS).toISOString();
  const failedCutoff = new Date(now - WEBHOOK_EVENT_FAILED_RETENTION_MS).toISOString();
  const limit = Math.max(1, Math.min(2000, Number(batchSize) || WEBHOOK_EVENT_CLEANUP_BATCH));
  const batches = Math.max(1, Number(maxBatches) || 1);
  let deletedDone = 0;
  let deletedFailed = 0;
  let ran = 0;
  const candidates = await sql(
    `select
       exists(select 1 from webhook_events where status in ('done', 'processed') and coalesce(processed_at, received_at) < $1) as has_done,
       exists(select 1 from webhook_events where status not in ('done', 'processed') and coalesce(processed_at, received_at) < $2) as has_failed`,
    [doneCutoff, failedCutoff],
  );
  if (!candidates[0]?.has_done && !candidates[0]?.has_failed) {
    return { ok: true, deleted_done: 0, deleted_failed: 0, batches: 0 };
  }
  for (let i = 0; i < batches; i += 1) {
    if (await hasActiveCall(current)) break;
    const changes = await batchSql([
      {
        sql: `delete from webhook_events where event_id in (select event_id from webhook_events where status in ('done', 'processed') and coalesce(processed_at, received_at) < ? order by received_at asc limit ${limit})`,
        params: [doneCutoff],
      },
      {
        sql: `delete from webhook_events where event_id in (select event_id from webhook_events where status not in ('done', 'processed') and coalesce(processed_at, received_at) < ? order by received_at asc limit ${limit})`,
        params: [failedCutoff],
      },
    ]);
    const doneChanges = Number(changes?.[0]?.meta?.changes ?? 0);
    const failedChanges = Number(changes?.[1]?.meta?.changes ?? 0);
    deletedDone += doneChanges;
    deletedFailed += failedChanges;
    ran += 1;
    if (doneChanges < limit && failedChanges < limit) break;
    if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
  if (deletedDone > 0 || deletedFailed > 0) {
    logger.info("webhook_events_pruned", {
      deleted_done: deletedDone,
      deleted_failed: deletedFailed,
      batches: ran,
    });
  }
  return { ok: true, deleted_done: deletedDone, deleted_failed: deletedFailed, batches: ran };
}

export function startWebhookCleanupTicker(app) {
  let timer = null;
  let stopped = false;
  const schedule = () => {
    if (stopped) return;
    timer = setTimeout(async () => {
      try {
        await pruneWebhookEvents(Date.now(), { maxBatches: 1, app });
      } catch (error) {
        logger.warn("webhook_event_cleanup_failed", {
          message: error?.message || "failed",
          code: error?.code ?? null,
          status: error?.status ?? null,
        });
      }
      if (!stopped) schedule();
    }, WEBHOOK_EVENT_CLEANUP_INTERVAL_MS);
    if (typeof timer.unref === "function") timer.unref();
  };
  schedule();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = null;
  };
}
