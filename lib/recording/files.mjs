// Recording files: Telnyx recording webhooks, lost-webhook recovery, delete
// with proof and expiry deletion. Audio stays in the customer bucket; rows keep
// only paths, states and times. Docs used (copied under ../docs):
// - call-recording-saved.md: payload call_leg_id, call_session_id, client_state,
//   recording_started_at/ended_at, recording_urls.wav, public_recording_urls.
// - call-recording-error.md: payload call_leg_id, call_session_id, client_state,
//   reason enum. The call itself is never affected.
// - storing-call-recordings.md: real saved payload also includes recording_id,
//   and a custom bucket link is s3://<bucket>/<path> (no key).
// - list-all-call-recordings.md: GET /recordings?filter[call_leg_id]= returns
//   data[] with id, call_leg_id, status (completed) and download_urls.wav.
// - delete-a-call-recording.md: DELETE /recordings/{recording_id}; 404 = gone.
import { sql } from "../db.mjs";
import { writeAudit } from "../auth.mjs";
import { decodeClientState } from "../client-state.mjs";
import { logger } from "../logger.mjs";
import { createTelnyxClient } from "../telnyx-client.mjs";
import { defaultEnv } from "../env-default.mjs";
import { deleteTranscript } from "./transcript.mjs";
import {
  getRecordingSettings,
  httpError,
  recordingConfig,
  recordingExpiresAt,
  recordingStorage,
} from "./settings.mjs";
import {
  getRecordingRow,
  getRecordingRowByCall,
  insertRecordingRow,
  newRecordingRow,
  recordingShape,
} from "./calls.mjs";

export const PLAYBACK_CHUNK_LIMIT = 32 * 1024 * 1024; // Edge reply limit
export const PLAYBACK_DEFAULT_CHUNK = 4 * 1024 * 1024;
export const TRANSCRIPT_MAX_BYTES = 20 * 1024 * 1024;
const TRANSCRIPT_READ_CHUNK = 1024 * 1024;
const TRANSCRIPT_TOO_LARGE_MESSAGE =
  "This transcript is too large to open here. Use the recording instead.";

async function readTranscriptBytes(store, path) {
  const total = typeof store.size === "function" ? await store.size(path) : null;
  if (total !== null && total !== undefined && total > TRANSCRIPT_MAX_BYTES) {
    throw httpError(TRANSCRIPT_TOO_LARGE_MESSAGE, 413, "TRANSCRIPT_TOO_LARGE");
  }
  const chunks = [];
  let offset = 0;
  while (offset <= TRANSCRIPT_MAX_BYTES) {
    const start = offset;
    const end = Math.min(start + TRANSCRIPT_READ_CHUNK, TRANSCRIPT_MAX_BYTES + 1);
    const part = await store.read(path, { start, end });
    if (!part || part.length === 0) break;
    offset += part.length;
    if (offset > TRANSCRIPT_MAX_BYTES) {
      throw httpError(TRANSCRIPT_TOO_LARGE_MESSAGE, 413, "TRANSCRIPT_TOO_LARGE");
    }
    chunks.push(Buffer.from(part));
    if (part.length < end - start) break;
  }
  return Buffer.concat(chunks, offset);
}

// ---------------------------------------------------------------------------
// Reading finished transcripts from the bucket (never kept in the database)
// ---------------------------------------------------------------------------
export async function getTranscriptForRecording(id, { storage = null, env = defaultEnv(), fetchImpl } = {}) {
  const row = await getRecordingRow(id);
  if (!row) throw httpError("Recording not found", 404, "RECORDING_NOT_FOUND");
  if (row.status === "deleted" || row.deleted_at) {
    throw httpError("This recording was deleted.", 410, "RECORDING_DELETED");
  }
  if (row.expires_at && Date.parse(row.expires_at) <= Date.now()) {
    throw httpError("This recording has expired.", 410);
  }
  if (row.transcript_status !== "ready" || !row.transcript_path) {
    throw httpError("No transcript is ready for this recording.", 404, "TRANSCRIPT_NOT_READY");
  }
  const store = await recordingStorage({ env, storage, fetchImpl });
  if (!store) throw httpError("Recording isn't set up on this system yet. Tell the person who installed this system.", 503, "RECORDING_STORAGE_UNAVAILABLE");
  const bytes = await readTranscriptBytes(store, row.transcript_path);
  let parsed;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw httpError("The saved transcript could not be read.", 500, "TRANSCRIPT_UNREADABLE");
  }
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.turns)) {
    throw httpError("The saved transcript has an unexpected shape.", 500, "TRANSCRIPT_UNREADABLE");
  }
  return {
    version: 1,
    engine: parsed.engine ?? null,
    seconds: Number(parsed.seconds ?? 0),
    turns: parsed.turns.map((turn) => ({
      start: Number(turn.start ?? 0),
      end: Number(turn.end ?? 0),
      speaker: turn.speaker === "staff" ? "staff" : "caller",
      text: String(turn.text ?? ""),
    })),
  };
}

// ---------------------------------------------------------------------------
// Named policy for the undocumented upload-refusal behaviour.
// ---------------------------------------------------------------------------
// Pause audio fact from the live test (2026-12-24), kept as documentation:
// record_pause leaves digital silence in the file on both sides and keeps the
// call's own timeline (10 s pause -> 11.7 s silence; about 1.3 s around a pause
// is silent too). Transcript times therefore still match the call. Docs only
// say pause/resume, so this is tested behaviour, not docs.
//
// Live test (2026-12-24): a refused upload is lost - call.recording.error
// arrives, no file is written, nothing is listed and there is nothing to fetch
// later. The call carries on normally. Docs do not describe recovery, so we
// mark it failed with our own plain words, keep the call, warn admins and
// never retry. Match on the event name, never on the docs' reason wording.
export function whatHappensWhenUploadRefused() {
  return {
    callContinues: true,
    markFailed: true,
    retry: false,
    adminWarning: true,
    reason: "The recording was lost because storage refused the upload. The call was not affected. It will not be retried.",
  };
}

export function translateRecordingError(_reason) {
  return whatHappensWhenUploadRefused().reason;
}

// ---------------------------------------------------------------------------
// Webhooks: call.recording.saved / call.recording.error
// ---------------------------------------------------------------------------
export function savedPathFromPayload(payload, env = defaultEnv()) {
  const config = recordingConfig(env);
  const link = payload?.recording_urls?.wav;
  if (typeof link !== "string" || !link.trim()) {
    return { ok: false, reason: "The saved recording link was missing." };
  }
  const raw = link.trim();
  const notOurBucket = "The saved recording did not land in our configured bucket.";
  // Another place than our bucket (a foreign s3 bucket or any other link) is
  // treated as a safety event by handleRecordingSaved, not just a bad row.
  if (!raw.startsWith("s3://")) {
    return { ok: false, foreign: true, reason: notOurBucket };
  }
  const rest = raw.slice("s3://".length);
  const slash = rest.indexOf("/");
  if (slash <= 0) return { ok: false, reason: "The saved recording link was malformed." };
  const bucket = rest.slice(0, slash);
  const path = rest.slice(slash + 1);
  if (!config.bucket || bucket !== config.bucket) {
    return { ok: false, foreign: true, reason: notOurBucket };
  }
  if (!path || path.includes("..") || path.includes("\\") || path.length > 500) {
    return { ok: false, reason: "The saved recording path was not valid." };
  }
  return { ok: true, bucket, path };
}

function payloadIds(payload, state) {
  const ids = new Set();
  const add = (value) => {
    const text = typeof value === "string" ? value.trim() : "";
    if (text) ids.add(text);
  };
  add(payload?.call_control_id);
  add(payload?.call_leg_id);
  add(payload?.call_session_id);
  add(state?.sessionId);
  return ids;
}

function matchesIds(object, ids) {
  if (!object || typeof object !== "object") return false;
  for (const field of ["call_control_id", "call_leg_id", "call_session_id", "id", "call_id"]) {
    if (ids.has(String(object[field] ?? ""))) return true;
  }
  return false;
}

function callIdFromCenterRecords(records, ids) {
  for (const [key, value] of Object.entries(records ?? {})) {
    if (!value || typeof value !== "object") continue;
    if (key.startsWith("history:")) {
      if (
        matchesIds(value.call, ids) ||
        (Array.isArray(value.legs) && value.legs.some((leg) => matchesIds(leg, ids)))
      ) {
        return String(value.call?.id ?? key.slice("history:".length)) || null;
      }
    } else if (key.startsWith("call:")) {
      if (matchesIds(value, ids)) return String(value.id ?? key.slice("call:".length)) || null;
    } else if (key.startsWith("leg:")) {
      if (matchesIds(value, ids)) {
        return String(value.work_item_id ?? value.call_id ?? "") || null;
      }
    }
  }
  return null;
}

// A webhook may name a finished call that already left the Center for History,
// or a call still in the Center. Resolve its call id from either place without
// taking a Center turn, then match the recording row by call_id.
async function findCallIdForPayload(payload, state) {
  const ids = payloadIds(payload, state);
  if (ids.size === 0) return null;
  try {
    const rows = await sql(
      "select key, value from center_records where key like 'call:%' or key like 'leg:%' or key like 'history:%'",
    );
    const records = {};
    for (const row of rows) {
      try {
        records[row.key] = JSON.parse(row.value);
      } catch {
        // Skip a malformed record; the other rows can still match.
      }
    }
    const found = callIdFromCenterRecords(records, ids);
    if (found) return found;
  } catch {
    // Older databases may not have the Center store table; History still works.
  }
  try {
    for (const id of ids) {
      const legs = await sql(
        "select call_id, leg_data from call_history_legs where instr(leg_data, $1) > 0 limit 5",
        [id],
      );
      for (const row of legs) {
        try {
          if (matchesIds(JSON.parse(row.leg_data), ids)) return row.call_id;
        } catch {
          // Ignore an unreadable legacy row.
        }
      }
      const calls = await sql(
        "select call_id, call_data from call_history where instr(call_data, $1) > 0 limit 5",
        [id],
      );
      for (const row of calls) {
        try {
          if (matchesIds(JSON.parse(row.call_data), ids)) return row.call_id;
        } catch {
          // Ignore an unreadable legacy row.
        }
      }
    }
  } catch {
    // No History table yet; return no match.
  }
  return null;
}

async function recordingRowByColumn(column, value) {
  if (!value) return null;
  const rows = await sql(
    `select id, call_id from call_recordings where ${column} = $1 and status != 'deleted' order by created_at desc limit 1`,
    [String(value)],
  ).catch(() => []);
  return rows[0] ?? null;
}

async function recordingIdFromPayload(payload, { center = null } = {}) {
  const state = decodeClientState(payload?.client_state);
  if (state?.role === "recording" && typeof state.recordingId === "string") {
    return { recordingId: state.recordingId, callId: state.sessionId ?? null };
  }
  // Some saved payloads may omit client_state; fall back to the customer leg
  // ids we stored when the recording started.
  for (const column of ["call_control_id", "call_leg_id", "call_session_id"]) {
    const row = await recordingRowByColumn(column, payload?.[column]);
    if (row) return { recordingId: row.id, callId: row.call_id };
  }
  // Client state from another leg still names the call; otherwise find the
  // finished call in History or the live/pending call in the Center.
  let callId = typeof state?.sessionId === "string" && state.sessionId ? state.sessionId : null;
  if (callId) {
    const rows = await sql(
      "select id, call_id from call_recordings where call_id = $1 and status != 'deleted' limit 1",
      [callId],
    ).catch(() => []);
    if (rows[0]) return { recordingId: rows[0].id, callId: rows[0].call_id };
  }
  callId = await findCallIdForPayload(payload, state);
  if (callId) {
    const rows = await sql(
      "select id, call_id from call_recordings where call_id = $1 and status != 'deleted' limit 1",
      [callId],
    ).catch(() => []);
    if (rows[0]) return { recordingId: rows[0].id, callId: rows[0].call_id };
  }
  return { recordingId: null, callId: callId ?? state?.sessionId ?? null };
}

// The row a webhook belongs to. Due work writes rows beside the call path, so
// the webhook can arrive first. If the row never made it (a failed save, a
// restart), make it now: a file without a row would never be shown, deleted
// or expired.
async function rowForWebhook(payload, { env, now }) {
  const { recordingId, callId } = await recordingIdFromPayload(payload);
  if (!recordingId) return null;
  const row = await getRecordingRow(recordingId);
  if (row || typeof callId !== "string" || !callId) return row;
  const other = await getRecordingRowByCall(callId);
  if (other) return other;
  const settings = await getRecordingSettings(env);
  logger.warn("recording_row_made_from_webhook", { recordingId });
  return insertRecordingRow(
    newRecordingRow({
      id: recordingId,
      callId,
      callLegId: payload?.call_leg_id ?? null,
      callSessionId: payload?.call_session_id ?? null,
      settings,
      now,
    }),
  );
}

function durationSecondsBetween(startIso, endIso) {
  const start = Date.parse(startIso ?? "");
  const end = Date.parse(endIso ?? "");
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return Math.round((end - start) / 1000);
}

// A saved file that names another place than our bucket means Telnyx stored
// our audio somewhere we do not control. Delete only our own recording_id at
// Telnyx (docs/delete-a-call-recording.md), mark the row failed, switch
// recording OFF so nothing new starts, and leave a plain admin warning. The
// foreign link itself is never stored, logged or echoed.
async function handleForeignSavedRecording(row, payload, { env, now, client, webhookRecordingId, nowIso }) {
  const telnyxId =
    webhookRecordingId ||
    (typeof row.recording_id === "string" ? row.recording_id.trim() || null : null);
  let deleteFailed = false;
  if (telnyxId) {
    let active = client;
    if (!active && recordingConfig(env).accessKey) {
      try {
        active = createTelnyxClient({ env });
      } catch {
        active = null;
      }
    }
    if (active && typeof active.deleteCallRecording === "function") {
      try {
        await active.deleteCallRecording(telnyxId);
      } catch (error) {
        if (error?.status !== 404) {
          deleteFailed = true;
          logger.warn("recording_foreign_bucket_delete_failed", {
            status: error?.status ?? 0,
            code: error?.code ?? null,
          });
        }
      }
    }
  } else {
    deleteFailed = true;
  }
  const reason =
    "The saved recording did not land in our configured bucket. Recording was turned off.";
  await sql(
    `update call_recordings
     set status = 'failed', failure_reason = $1, transcript_status = 'none',
         call_leg_id = coalesce($2, call_leg_id),
         call_session_id = coalesce($3, call_session_id),
         recording_id = coalesce($4, recording_id),
         expires_at = $5, updated_at = $6
     where id = $7 and status != 'deleted'`,
    [
      reason,
      payload?.call_leg_id ?? null,
      payload?.call_session_id ?? null,
      webhookRecordingId,
      recordingExpiresAt(row.retention_days, now),
      nowIso,
      row.id,
    ],
  );
  await sql(
    "update recording_settings set record_calls = 0, updated_at = $1 where id = 'main'",
    [nowIso],
  );
  await writeAudit({
    userId: null,
    role: null,
    action: "recording.settings",
    resource: "main",
    detail: `Recording turned off after a saved file landed outside our configured bucket (delete_failed=${deleteFailed ? "yes" : "no"}).`,
  }).catch(() => {});
  logger.warn("recording_foreign_bucket", { deleteFailed });
  return {
    ok: true,
    failed: true,
    recordingDisabled: true,
    reason,
    recording: recordingShape(await getRecordingRow(row.id)),
  };
}

export async function handleRecordingSaved(
  payload = {},
  { env = defaultEnv(), now = Date.now(), client = null, center = null } = {},
) {
  const row = await rowForWebhook(payload, { env, now });
  if (!row) return { ok: true, ignored: true, reason: "unknown_recording" };
  if (row.status === "completed" && row.bucket_path) return { ok: true, duplicate: true };
  if (row.status === "deleted" || row.deleted_at) return { ok: true, ignored: true, reason: "deleted" };
  const extracted = savedPathFromPayload(payload, env);
  const nowIso = new Date(now).toISOString();
  const webhookRecordingId = typeof payload?.recording_id === "string" ? payload.recording_id.trim() || null : null;
  if (!extracted.ok) {
    if (extracted.foreign) {
      return handleForeignSavedRecording(row, payload, {
        env,
        now,
        client,
        webhookRecordingId,
        nowIso,
      });
    }
    await sql(
      `update call_recordings
       set status = 'failed', failure_reason = $1, transcript_status = 'none',
           call_leg_id = coalesce($2, call_leg_id),
           call_session_id = coalesce($3, call_session_id),
           recording_id = coalesce($4, recording_id),
           expires_at = $5, updated_at = $6
       where id = $7 and status != 'deleted'`,
      [
        extracted.reason,
        payload?.call_leg_id ?? null,
        payload?.call_session_id ?? null,
        webhookRecordingId,
        recordingExpiresAt(row.retention_days, now),
        nowIso,
        row.id,
      ],
    );
    return {
      ok: true,
      failed: true,
      reason: extracted.reason,
      recording: recordingShape(await getRecordingRow(row.id)),
    };
  }
  const startedAt = payload?.recording_started_at ?? row.started_at ?? nowIso;
  const endedAt = payload?.recording_ended_at ?? nowIso;
  const duration = durationSecondsBetween(startedAt, endedAt);
  const endMs = Date.parse(endedAt);
  const expiresAt = recordingExpiresAt(row.retention_days, Number.isFinite(endMs) ? endMs : now);
  const wanted = Boolean(Number(row.transcript_wanted ?? 0));
  const transcriptPath = `transcripts/${row.id}.json`;
  const transcriptStatus = wanted ? (row.transcript_status === "ready" ? "ready" : "pending") : "none";
  await sql(
    `update call_recordings
     set status = 'completed',
         failure_reason = null,
         bucket_path = $1,
         transcript_path = $2,
         transcript_status = $3,
         started_at = $4,
         ended_at = $5,
         duration_seconds = $6,
         expires_at = $7,
         call_leg_id = coalesce($8, call_leg_id),
         call_session_id = coalesce($9, call_session_id),
         recording_id = coalesce($10, recording_id),
         updated_at = $11
     where id = $12 and status != 'deleted'`,
    [
      extracted.path,
      wanted ? transcriptPath : null,
      transcriptStatus,
      startedAt,
      endedAt,
      duration,
      expiresAt,
      payload?.call_leg_id ?? null,
      payload?.call_session_id ?? null,
      webhookRecordingId,
      nowIso,
      row.id,
    ],
  );
  return { ok: true, saved: true, recording: recordingShape(await getRecordingRow(row.id)) };
}

export async function handleRecordingError(
  payload = {},
  { env = defaultEnv(), now = Date.now(), center = null } = {},
) {
  const row = await rowForWebhook(payload, { env, now });
  if (!row) return { ok: true, ignored: true, reason: "unknown_recording" };
  if (row.status === "completed" && row.bucket_path) {
    // Out of order: the file arrived after an earlier error notice.
    return { ok: true, duplicate: true, ignored: "already_saved" };
  }
  if (row.status === "deleted" || row.deleted_at) return { ok: true, ignored: true, reason: "deleted" };
  const reason = translateRecordingError(payload?.reason);
  const nowIso = new Date(now).toISOString();
  const webhookRecordingId = typeof payload?.recording_id === "string" ? payload.recording_id.trim() || null : null;
  await sql(
    `update call_recordings
     set status = 'failed', failure_reason = $1,
         transcript_status = case when transcript_status = 'pending' then 'failed' else transcript_status end,
         transcript_error = case when transcript_status = 'pending' then 'The call recording was not saved.' else transcript_error end,
         call_leg_id = coalesce($2, call_leg_id),
         call_session_id = coalesce($3, call_session_id),
         recording_id = coalesce($4, recording_id),
         expires_at = $5, updated_at = $6
     where id = $7 and status != 'deleted' and status != 'completed'`,
    [
      reason,
      payload?.call_leg_id ?? null,
      payload?.call_session_id ?? null,
      webhookRecordingId,
      recordingExpiresAt(row.retention_days, now),
      nowIso,
      row.id,
    ],
  );
  return { ok: true, failed: true, reason };
}

// Telnyx's attached transcription webhook carries plain text only (no speaker
// turns or word times) and this app never asks Telnyx to transcribe the
// recording itself: transcripts are made from the bucket file into the bucket
// JSON. Acknowledge the event without storing or logging its text.
export async function handleRecordingTranscriptionSaved(
  payload = {},
  { center = null } = {},
) {
  const { recordingId } = await recordingIdFromPayload(payload, { center });
  if (!recordingId) return { ok: true, ignored: true, reason: "unknown_recording" };
  const row = await getRecordingRow(recordingId);
  if (!row) return { ok: true, ignored: true, reason: "unknown_recording" };
  if (row.status === "deleted" || row.deleted_at) {
    return { ok: true, ignored: true, reason: "deleted" };
  }
  return { ok: true, ignored: true, reason: "attached_transcription_not_used" };
}

export function isRecordingWebhookEvent(eventType) {
  return (
    eventType === "call.recording.saved" ||
    eventType === "call.recording.error" ||
    eventType === "call.recording.transcription.saved" ||
    eventType === "call.recording.transcription"
  );
}

export async function handleRecordingWebhook(eventType, payload = {}, options = {}) {
  if (eventType === "call.recording.saved") return handleRecordingSaved(payload, options);
  if (eventType === "call.recording.error") return handleRecordingError(payload, options);
  if (
    eventType === "call.recording.transcription.saved" ||
    eventType === "call.recording.transcription"
  ) {
    return handleRecordingTranscriptionSaved(payload, options);
  }
  return { ok: true, ignored: eventType };
}

// ---------------------------------------------------------------------------
// Delete with proof
// ---------------------------------------------------------------------------
// docs/delete-a-call-recording.md: DELETE /recordings/{recording_id}; 404
// means the entry is already gone. Only entries proven to be ours (our saved
// recording_id or an entry listed with our call_leg_id) are deleted.
async function deleteTelnyxEntry(row, { client, env = defaultEnv() }) {
  let active = client;
  if (!active && recordingConfig(env).accessKey) active = createTelnyxClient({ env });
  if (!active) {
    // Demo mode: no live Telnyx recording entry exists.
    return [row.recording_id, row.call_leg_id].filter(Boolean);
  }
  const ids = new Set();
  if (row.recording_id) ids.add(String(row.recording_id));
  if (row.call_leg_id && typeof active.listCallRecordings === "function") {
    const listed = await active.listCallRecordings({ callLegId: row.call_leg_id });
    for (const item of listed?.data ?? []) {
      if (!item?.id) continue;
      if (String(item.call_leg_id ?? "") !== String(row.call_leg_id)) continue;
      ids.add(String(item.id));
    }
  }
  const deleted = [];
  for (const id of ids) {
    if (typeof active.deleteCallRecording !== "function") continue;
    try {
      await active.deleteCallRecording(id);
      deleted.push(id);
    } catch (error) {
      if (error?.status === 404) {
        deleted.push(id);
        continue;
      }
      throw error;
    }
  }
  return deleted;
}

export async function deleteRecordingRecord(
  id,
  { actor = null, reason = "deleted_by_staff", storage = null, client = null, env = defaultEnv(), fetchImpl, now = Date.now() } = {},
) {
  const row = await getRecordingRow(id);
  if (!row) throw httpError("Recording not found", 404, "RECORDING_NOT_FOUND");
  if (row.status === "deleted" && row.file_deleted && row.telnyx_deleted) {
    return recordingShape(row);
  }
  if (["starting", "recording", "paused"].includes(row.status)) {
    throw httpError(
      "This call is still being recorded. Stop the recording before deleting it.",
      409,
      "RECORDING_STILL_RECORDING",
    );
  }
  const store = await recordingStorage({ env, storage, fetchImpl });
  if ((row.bucket_path || row.transcript_path) && !store) {
    throw httpError("Recording isn't set up on this system yet, so the file could not be removed. Tell the person who installed this system.", 503, "RECORDING_STORAGE_UNAVAILABLE");
  }
  // Remove audio and prove it is gone.
  if (row.bucket_path && store) {
    await store.delete(row.bucket_path);
    if (await store.exists(row.bucket_path)) {
      throw httpError("The recording file could not be removed from storage.", 502, "RECORDING_DELETE_UNPROVEN");
    }
  }
  // deleteTranscript removes the finished file and any half-made work files,
  // then proves every one is gone.
  if (row.transcript_path && store) {
    try {
      await deleteTranscript({ storage: store, transcriptPath: row.transcript_path });
    } catch {
      throw httpError("The transcript file could not be removed from storage.", 502, "TRANSCRIPT_DELETE_UNPROVEN");
    }
  }
  // Remove Telnyx's recording entry too.
  let telnyxDeleted = true;
  try {
    await deleteTelnyxEntry(row, { client, env });
  } catch (error) {
    logger.warn("recording_telnyx_delete_failed", { status: error?.status ?? 0, code: error?.code ?? null });
    throw httpError("The phone system could not remove the recording. Try again.", 502, "RECORDING_TELNYX_DELETE_FAILED");
  }
  const nowIso = new Date(now).toISOString();
  await sql(
    `update call_recordings
     set status = 'deleted', deleted_at = $1, deleted_by = $2, delete_reason = $3,
         file_deleted = 1, telnyx_deleted = $4, transcript_status = 'none',
         updated_at = $1
     where id = $5`,
    [nowIso, actor?.id ?? actor?.name ?? "admin", String(reason ?? "deleted_by_staff").slice(0, 120), telnyxDeleted ? 1 : 0, id],
  );
  return recordingShape(await getRecordingRow(id));
}

export async function deleteRecordingForAdmin(id, options = {}) {
  const shape = await deleteRecordingRecord(id, options);
  await writeAudit({
    userId: options.actor?.id ?? null,
    role: options.actor?.role ?? null,
    action: "recording.deleted",
    resource: id,
    detail: `Recording deleted (${options.reason ?? "deleted_by_staff"})`,
  }).catch(() => {});
  return shape;
}

