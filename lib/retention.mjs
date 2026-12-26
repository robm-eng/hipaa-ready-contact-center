import { batchSql, sql } from "./db.mjs";
import { logger } from "./logger.mjs";
import { runRecordingRetention } from "./recording/minute-job.mjs";

function redactStoredCall(call) {
  let changed = false;
  if (call.caller_number && call.caller_number !== "[redacted]") {
    call.caller_number = "[redacted]";
    changed = true;
  }
  if (call.destination_number && call.destination_number !== "[redacted]") {
    call.destination_number = "[redacted]";
    changed = true;
  }
  if (call.caller_label && call.caller_label !== "Caller") {
    call.caller_label = "Caller";
    changed = true;
  }
  if (call.wrap_notes) {
    call.wrap_notes = null;
    changed = true;
  }
  if (call.transfer_note) {
    call.transfer_note = null;
    changed = true;
  }
  return changed;
}

// D20: retention expiry and minimization. Ended work older than retentionDays
// is removed; older than redactAfterDays has caller numbers/labels and notes
// minimized. Returns what changed so tests and reports can prove it.
export async function runRetention(now = Date.now(), { app = null, skipEnsure = false } = {}) {
  let current = app;
  if (!current) {
    const { ensureApp } = await import("./center/app.mjs");
    current = await ensureApp();
  }
  const state = await current.ask("state", { viewer: { role: "admin" } });
  const settings = state.snapshot?.settings ?? {};
  const retentionDays = Math.max(1, Number(settings.retentionDays ?? 30) || 30);
  const redactAfterDays = Math.max(1, Number(settings.redactAfterDays ?? 7) || 7);
  const purgeCutoff = now - retentionDays * 86400 * 1000;
  const redactCutoff = now - redactAfterDays * 86400 * 1000;

  const turn = await current.submit({
    type: "app.retention",
    purgeCutoff,
    redactCutoff,
    internal: true,
  });
  const planResult = turn.result ?? {};
  const purgeIds = new Set(planResult.purgeIds ?? []);
  const redactIds = new Set(planResult.redactIds ?? []);
  let purgedCalls = Number(planResult.purged_calls ?? 0);
  let redactedCalls = Number(planResult.redacted_calls ?? 0);
  const purgedCallbacks = Number(planResult.purged_callbacks ?? 0);

  // Finished calls stored in the history tables.
  const storedRows = await batchSql([
    { sql: "select call_id, call_data from call_history", params: [] },
  ]).catch(() => []);
  const historyRows = Array.isArray(storedRows?.[0]?.results) ? storedRows[0].results : [];
  const statements = [];
  let storedPurged = 0;
  let storedRedacted = 0;
  for (const row of historyRows) {
    let call;
    try {
      call = JSON.parse(row.call_data);
    } catch {
      continue;
    }
    const ended = Date.parse(call?.ended_at ?? call?.updated_at ?? call?.created_at);
    if (!Number.isFinite(ended)) continue;
    if (ended < purgeCutoff) {
      purgeIds.add(row.call_id);
      storedPurged += 1;
      statements.push(
        { sql: "delete from call_history_legs where call_id = ?", params: [row.call_id] },
        { sql: "delete from call_history where call_id = ?", params: [row.call_id] },
      );
      continue;
    }
    if (ended < redactCutoff) {
      const copy = { ...call };
      if (redactStoredCall(copy)) {
        redactIds.add(row.call_id);
        storedRedacted += 1;
        statements.push({
          sql: `update call_history set
                  caller_number = ?, caller_label = ?, call_data = ?, written_at = ?
                where call_id = ?`,
          params: [
            copy.caller_number ?? null,
            copy.caller_label ?? null,
            JSON.stringify(copy),
            new Date(now).toISOString(),
            row.call_id,
          ],
        });
      }
    }
  }
  if (statements.length > 0) await batchSql(statements);
  purgedCalls += storedPurged;
  redactedCalls += storedRedacted;
  if (storedPurged > 0 || storedRedacted > 0) {
    await current
      .submit({ type: "app.retention.drafts", callIds: [...purgeIds, ...redactIds], internal: true })
      .catch(() => {});
  }

  // Keep login attempts from growing without bound.
  const isoCutoff = new Date(purgeCutoff).toISOString();
  await sql("delete from shift_log where at < ?", [isoCutoff]).catch(() => {});
  await sql("delete from login_attempts where attempted_at < $1", [
    new Date(now - 86400 * 1000 * 7).toISOString(),
  ]).catch(() => {});
  // Legacy call_drafts table rows are still pruned when present.
  for (const callId of new Set([...purgeIds, ...redactIds])) {
    await sql("delete from call_drafts where call_id = $1", [callId]).catch(() => {});
  }
  await sql("delete from call_drafts where updated_at < $1", [isoCutoff]).catch(() => {});

  const recordings = await runRecordingRetention(now).catch((error) => {
    logger.warn("recording_retention_failed", { message: error.message });
    return { skipped: true, deleted: 0 };
  });
  const result = {
    ok: true,
    retention_days: retentionDays,
    redact_after_days: redactAfterDays,
    purged_calls: purgedCalls,
    purged_callbacks: purgedCallbacks,
    redacted_calls: redactedCalls,
    recordings_deleted: recordings.deleted ?? 0,
    cutoff: new Date(purgeCutoff).toISOString(),
  };
  logger.info("retention_run", { purged_calls: purgedCalls, redacted_calls: redactedCalls });
  return result;
}
