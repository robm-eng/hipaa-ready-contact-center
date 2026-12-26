// Every-minute recording job: lost-webhook recovery via Telnyx's list API,
// expiry deletion with proof and bounded transcript progress. Rows are claimed
// in the database before work so two servers never do the same row twice.
// Docs used (copied under ../docs):
// - list-all-call-recordings.md: GET /recordings?filter[call_leg_id]= returns
//   data[] with id, call_leg_id, status (completed) and download_urls.wav.
// - delete-a-call-recording.md: DELETE /recordings/{recording_id}; 404 = gone.
// - transcribe-speech-to-text.md / p-models.md: pre-recorded transcription.
import { sql } from "../db.mjs";
import { logger } from "../logger.mjs";
import { createTelnyxClient } from "../telnyx-client.mjs";
import { defaultEnv } from "../env-default.mjs";
import { transcribeNext as realTranscribeNext } from "./transcript.mjs";
import { createTelnyxTranscribe, DEFAULT_ENGINE } from "./transcribe-telnyx.mjs";
import { deleteRecordingRecord, handleRecordingSaved } from "./files.mjs";
import { recordingExpiresAt, recordingStorage } from "./settings.mjs";

// Wait for Telnyx's webhook retries (about a minute) before asking the list API.
export const LOST_WEBHOOK_GRACE_MS = 2 * 60 * 1000;
// After this long with no webhook and nothing listed by Telnyx, give up.
export const LOST_WEBHOOK_GIVE_UP_MS = 15 * 60 * 1000;
// docs/recording-start.md: max_length is 43200 s (12 hours). A row still
// starting, recording or paused 13 hours after creation missed its end event,
// so it is treated as ended at that point.
export const UNENDED_RECORDING_STALE_MS = 13 * 60 * 60 * 1000;
// When asking Telnyx for a lost file keeps failing, stop after 24 hours.
export const LOST_LOOKUP_GIVE_UP_MS = 24 * 60 * 60 * 1000;
// A claim lasts longer than one tick so a second server skips the row.
const RECORDING_CLAIM_LEASE_MS = 5 * 60 * 1000;
// The job runs in the background once a minute and never overlaps itself, so
// it may use most of that minute: a short call's transcript finishes in one go.
const TICK_BUDGET_MS = 50 * 1000;

// ---------------------------------------------------------------------------
// Every-minute job: lost webhooks, expiry deletion, transcript progress
// ---------------------------------------------------------------------------
function resolveTranscribe(explicit, env, engine) {
  if (typeof explicit === "function") return explicit;
  const apiKey = String(env?.TELNYX_API_KEY ?? "").trim();
  if (!apiKey) return null;
  // docs/transcribe-speech-to-text.md + p-models.md: real Telnyx engine call.
  return createTelnyxTranscribe({ apiKey, engine: engine || DEFAULT_ENGINE });
}

function lostFileClient(client, env) {
  if (client) return client;
  if (!String(env?.TELNYX_API_KEY ?? "").trim()) return null;
  return createTelnyxClient({ env });
}

function completedRecordingForLeg(listed, callLegId) {
  const items = Array.isArray(listed?.data) ? listed.data : [];
  return (
    items.find(
      (item) =>
        item &&
        item.status === "completed" &&
        item?.download_urls?.wav &&
        (!item.call_leg_id || String(item.call_leg_id) === String(callLegId)),
    ) ?? null
  );
}

// Atomic claim: only the first server to set claimed_until gets the row.
async function claimRecordingRow(rowId, nowMs) {
  const nowIso = new Date(nowMs).toISOString();
  const until = new Date(nowMs + RECORDING_CLAIM_LEASE_MS).toISOString();
  const rows = await sql(
    `update call_recordings set claimed_until = $1
     where id = $2 and (claimed_until is null or claimed_until <= $3)
     returning id`,
    [until, rowId, nowIso],
  );
  return rows.length ? until : null;
}

async function releaseRecordingRow(rowId, claim) {
  if (!claim) return;
  await sql("update call_recordings set claimed_until = null where id = $1 and claimed_until = $2", [
    rowId,
    claim,
  ]);
}

async function endStaleRecordingRows(nowMs, nowIso) {
  const staleBefore = new Date(nowMs - UNENDED_RECORDING_STALE_MS).toISOString();
  const stale = await sql(
    `select id, created_at from call_recordings
     where status in ('starting', 'recording', 'paused')
       and call_ended_at is null and created_at <= $1`,
    [staleBefore],
  );
  for (const row of stale) {
    const createdMs = Date.parse(row.created_at);
    const endedMs = Number.isFinite(createdMs) ? createdMs + UNENDED_RECORDING_STALE_MS : nowMs;
    const endedIso = new Date(Math.min(endedMs, nowMs)).toISOString();
    await sql(
      `update call_recordings set call_ended_at = $1, updated_at = $2
       where id = $3 and call_ended_at is null
         and status in ('starting', 'recording', 'paused')`,
      [endedIso, nowIso, row.id],
    );
  }
}

async function markLostRecordingFailed(row, reason, event, { nowMs, nowIso, stats }) {
  await sql(
    `update call_recordings
     set status = 'failed', failure_reason = $1, transcript_status = 'none',
         expires_at = $2, updated_at = $3
     where id = $4 and status in ('starting', 'recording', 'paused')`,
    [reason, recordingExpiresAt(row.retention_days, nowMs), nowIso, row.id],
  );
  stats.lost_marked += 1;
  logger.warn(event, { recordingId: row.id });
}

async function processLostWebhooks({ nowMs, nowIso, env, client, stats }) {
  const lostCutoff = new Date(nowMs - LOST_WEBHOOK_GRACE_MS).toISOString();
  const giveUpBefore = new Date(nowMs - LOST_WEBHOOK_GIVE_UP_MS).toISOString();
  const lookupGiveUpBefore = new Date(nowMs - LOST_LOOKUP_GIVE_UP_MS).toISOString();
  const lost = await sql(
    `select * from call_recordings
     where status in ('starting', 'recording', 'paused')
       and call_ended_at is not null and call_ended_at <= $1
       and (claimed_until is null or claimed_until <= $2)`,
    [lostCutoff, nowIso],
  );
  let askClient;
  for (const row of lost) {
    const claim = await claimRecordingRow(row.id, nowMs);
    if (!claim) continue;
    try {
      let item = null;
      if (row.call_leg_id) {
        if (askClient === undefined) askClient = lostFileClient(client, env);
        if (askClient && typeof askClient.listCallRecordings === "function") {
          try {
            const listed = await askClient.listCallRecordings({ callLegId: row.call_leg_id });
            item = completedRecordingForLeg(listed, row.call_leg_id);
          } catch (error) {
            logger.warn("recording_lost_lookup_failed", {
              status: error?.status ?? 0,
              code: error?.code ?? null,
            });
            if (row.call_ended_at <= lookupGiveUpBefore) {
              await markLostRecordingFailed(
                row,
                "The recording file could not be checked in time.",
                "recording_lost_lookup_marked_failed",
                { nowMs, nowIso, stats },
              );
            }
            continue;
          }
        }
      }
      if (item) {
        const saved = await handleRecordingSaved(
          {
            client_state: row.client_state,
            call_leg_id: row.call_leg_id ?? item.call_leg_id ?? null,
            call_session_id: row.call_session_id ?? item.call_session_id ?? null,
            recording_id: item.id ?? null,
            recording_started_at: item.recording_started_at ?? row.started_at ?? null,
            recording_ended_at: item.recording_ended_at ?? nowIso,
            recording_urls: { wav: item.download_urls.wav },
          },
          { env, now: nowMs },
        );
        if (saved?.saved) stats.lost_recovered += 1;
        continue;
      }
      if (row.call_ended_at <= giveUpBefore) {
        await markLostRecordingFailed(
          row,
          "The recording file never arrived.",
          "recording_lost_webhook_marked_failed",
          { nowMs, nowIso, stats },
        );
      }
    } finally {
      await releaseRecordingRow(row.id, claim);
    }
  }
}

const toMs = (value) => (typeof value === "number" ? value : Date.parse(value));

async function expireClaimedRow(row, nowMs, stats, work) {
  const claim = await claimRecordingRow(row.id, nowMs);
  if (!claim) return;
  try {
    await work();
  } catch (error) {
    stats.failed += 1;
    logger.warn("recording_expiry_delete_failed", { code: error?.code ?? null, status: error?.status ?? 0 });
  } finally {
    await releaseRecordingRow(row.id, claim);
  }
}

async function expireDueRecordings({
  now = Date.now(),
  nowIso = new Date(now).toISOString(),
  storage = null,
  fetchImpl,
  env = defaultEnv(),
  client = null,
  stats = { expired_deleted: 0, failed: 0 },
} = {}) {
  const nowMs = toMs(now);
  const expireRow = (row) =>
    deleteRecordingRecord(row.id, {
      actor: { id: "retention", name: "retention" },
      reason: "expired",
      storage,
      client,
      env,
      fetchImpl,
      now: nowMs,
    });

  // Failed rows from before this rule have no expiry: give them one, and
  // delete the ones whose retention already passed.
  const failedNoExpiry = await sql(
    `select * from call_recordings
     where status = 'failed' and expires_at is null
       and (claimed_until is null or claimed_until <= $1)`,
    [nowIso],
  );
  for (const row of failedNoExpiry) {
    await expireClaimedRow(row, nowMs, stats, async () => {
      const fromMs = Date.parse(row.updated_at ?? row.created_at ?? "") || nowMs;
      const expiresAt = recordingExpiresAt(row.retention_days, fromMs);
      if (expiresAt <= nowIso) {
        await expireRow(row);
        stats.expired_deleted += 1;
      } else {
        await sql(
          "update call_recordings set expires_at = $1 where id = $2 and expires_at is null",
          [expiresAt, row.id],
        );
      }
    });
  }

  const expired = await sql(
    `select * from call_recordings
     where status != 'deleted' and expires_at is not null and expires_at <= $1
       and (claimed_until is null or claimed_until <= $2)`,
    [nowIso, nowIso],
  );
  for (const row of expired) {
    await expireClaimedRow(row, nowMs, stats, async () => {
      await expireRow(row);
      stats.expired_deleted += 1;
    });
  }
  return stats;
}

export async function runRecordingMinuteTick({
  now = Date.now(),
  storage = null,
  fetchImpl,
  env = defaultEnv(),
  client = null,
  transcribe = null,
  transcribeNext = null,
  maxMs = TICK_BUDGET_MS,
  keyterms = [],
} = {}) {
  const stats = {
    lost_marked: 0,
    lost_recovered: 0,
    expired_deleted: 0,
    transcripts_done: 0,
    transcripts_pending: 0,
    transcripts_failed: 0,
    failed: 0,
  };
  const nowIso = new Date(now).toISOString();
  const nowMs = toMs(now);
  const tickStart = Date.now();

  // 1. Files whose saved webhook was lost: rows active 13 hours after creation
  // missed their end event and count as ended; then ask Telnyx first and only
  // give up after 15 min (or after 24 h if Telnyx cannot be asked).
  await endStaleRecordingRows(nowMs, nowIso);
  await processLostWebhooks({ nowMs, nowIso, env, client, stats });

  // 2. Retention/expiry deletion with proof.
  await expireDueRecordings({ now: nowMs, nowIso, storage, fetchImpl, env, client, stats });

  // 3. Transcript progress: one bounded step for each pending recording.
  // Failed is final and never selected again; pending older than 24 hours is
  // closed as failed without calling the engine.
  const pending = await sql(
    `select * from call_recordings
     where status = 'completed' and transcript_wanted = 1
       and transcript_status = 'pending'
       and transcript_path is not null and bucket_path is not null
       and (expires_at is null or expires_at > $1)
       and (claimed_until is null or claimed_until <= $1)
     order by ended_at asc limit 5`,
    [nowIso],
  );
  if (pending.length) {
    let store = null;
    try {
      store = await recordingStorage({ env, storage, fetchImpl });
    } catch (error) {
      logger.warn("recording_transcript_setup_failed", { code: error?.code ?? null });
    }
    if (store) {
      for (const row of pending) {
        if (Date.now() - tickStart > maxMs) break;
        const claim = await claimRecordingRow(row.id, nowMs);
        if (!claim) continue;
        try {
          const ageStart = row.ended_at ?? row.created_at ?? row.updated_at;
          const staleBefore = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
          if (ageStart && ageStart <= staleBefore) {
            await sql(
              `update call_recordings
               set transcript_status = 'failed',
                   transcript_error = 'The transcript took too long to finish.',
                   updated_at = $1
               where id = $2 and transcript_status = 'pending'`,
              [new Date(nowMs).toISOString(), row.id],
            );
            stats.transcripts_failed += 1;
            continue;
          }
          const engine = row.transcription_engine || DEFAULT_ENGINE;
          const perEngine = transcribe && typeof transcribe === "object" ? transcribe[engine] : transcribe;
          const transcribeFn = perEngine ?? resolveTranscribe(null, env, engine);
          if (!transcribeFn) {
            await sql(
              `update call_recordings
               set transcript_status = 'failed',
                   transcript_error = 'The transcription engine is not configured.',
                   updated_at = $1
               where id = $2 and transcript_status = 'pending'`,
              [new Date().toISOString(), row.id],
            );
            stats.transcripts_failed += 1;
            continue;
          }
          const remaining = Math.max(1000, maxMs - (Date.now() - tickStart));
          const result = await (transcribeNext ?? realTranscribeNext)({
            storage: store,
            recordingPath: row.bucket_path,
            transcriptPath: row.transcript_path,
            transcribe: transcribeFn,
            engine,
            keyterms,
            maxMs: remaining,
          });
          if (result?.done) {
            await sql(
              `update call_recordings
               set transcript_status = 'ready', transcript_error = null,
                   updated_at = $1
               where id = $2 and status = 'completed' and transcript_status = 'pending'`,
              [new Date().toISOString(), row.id],
            );
            stats.transcripts_done += 1;
          } else {
            stats.transcripts_pending += 1;
          }
        } catch (error) {
          const plain = "The transcript could not be made.";
          await sql(
            `update call_recordings
             set transcript_status = 'failed', transcript_error = $1, updated_at = $2
             where id = $3 and status = 'completed' and transcript_status = 'pending'`,
            [plain, new Date().toISOString(), row.id],
          );
          stats.transcripts_failed += 1;
          logger.warn("recording_transcript_failed", { recordingId: row.id, code: error?.code ?? null });
        } finally {
          await releaseRecordingRow(row.id, claim);
        }
      }
    } else {
      stats.transcripts_pending += pending.length;
    }
  }
  return stats;
}

// Retention only expires rows; it never runs the lost-webhook or transcript
// work, which belongs to the single every-minute job.
export async function runRecordingRetention(now = Date.now(), options = {}) {
  const stats = { expired_deleted: 0, failed: 0 };
  await expireDueRecordings({ ...options, now: toMs(now), stats });
  return { deleted: stats.expired_deleted, skipped: false, ...stats };
}
