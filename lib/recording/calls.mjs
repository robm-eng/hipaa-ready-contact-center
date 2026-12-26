// Recording rows: public shape, reads and the row inserted by due work or a
// webhook. Audio stays in the configured bucket; the database holds metadata
// only. Start, pause/resume and stop are Center recording rules and commands.
import { sql } from "../db.mjs";
import { encodeClientState } from "../client-state.mjs";
import { TRANSCRIBE_DEFAULT_MODEL } from "./settings.mjs";

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function withOneRetry(fn) {
  try {
    return await fn();
  } catch {
    await wait(250);
    return fn();
  }
}

export function recordingShape(row) {
  if (!row) return null;
  const status = row.status;
  const expiresMs = row.expires_at ? Date.parse(row.expires_at) : NaN;
  const expired = Number.isFinite(expiresMs) && expiresMs <= Date.now();
  let liveLabel = "Not recorded";
  if (status === "starting") liveLabel = "Starting recording";
  else if (status === "recording") liveLabel = "Recording";
  else if (status === "paused") liveLabel = "Paused";
  return {
    id: row.id,
    call_id: row.call_id,
    status,
    live_label: liveLabel,
    failure_reason: row.failure_reason ?? null,
    duration_seconds: row.duration_seconds == null ? null : Number(row.duration_seconds),
    byte_size: row.byte_size == null ? null : Number(row.byte_size),
    started_at: row.started_at ?? null,
    ended_at: row.ended_at ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    expires_at: row.expires_at ?? null,
    transcript_status: row.transcript_status ?? "none",
    transcript_available:
      row.transcript_status === "ready" && Boolean(row.transcript_path) && !expired,
    transcript_error: row.transcript_error ?? null,
    paused: status === "paused",
    deleted_at: row.deleted_at ?? null,
    deleted_by: row.deleted_by ?? null,
    delete_reason: row.delete_reason ?? null,
    file_deleted: Boolean(Number(row.file_deleted ?? 0)),
    telnyx_deleted: Boolean(Number(row.telnyx_deleted ?? 0)),
    playable:
      status === "completed" && Boolean(row.bucket_path) && !row.deleted_at && !expired,
  };
}

export async function getRecordingRow(id) {
  const rows = await sql("select * from call_recordings where id = $1", [id]);
  return rows[0] ?? null;
}

export async function getRecordingRowByCall(callId) {
  const rows = await sql("select * from call_recordings where call_id = $1", [callId]);
  return rows[0] ?? null;
}

export async function recordingForCall(callId) {
  return recordingShape(await getRecordingRowByCall(callId));
}

export async function listRecordings({ callId = null, callIds = null, includeDeleted = true } = {}) {
  let rows;
  if (callId) rows = await sql("select * from call_recordings where call_id = $1 order by created_at desc", [callId]);
  else rows = await sql("select * from call_recordings order by created_at desc");
  const wanted = Array.isArray(callIds) ? new Set(callIds) : null;
  return rows
    .filter((row) => includeDeleted || row.status !== "deleted")
    .filter((row) => !wanted || wanted.has(row.call_id))
    .map(recordingShape);
}

export function stableRecordingCommandId(callId) {
  return `rec-${callId}-start`;
}

// Insert the row. Returns the row that stands for this call: ours, or one that
// another server saved first.
export async function insertRecordingRow(row) {
  const inserted = await withOneRetry(() =>
    sql(
      `insert into call_recordings (
         id, call_id, call_leg_id, call_session_id, status, command_id, client_state,
         transcript_wanted, transcript_status, transcription_engine, retention_days,
         created_at, updated_at
       ) values ($1, $2, $3, $4, 'starting', $5, $6, $7, 'none', $8, $9, $10, $10)
       on conflict (call_id) do nothing
       returning *`,
      [
        row.id,
        row.call_id,
        row.call_leg_id,
        row.call_session_id,
        row.command_id,
        row.client_state,
        row.transcript_wanted,
        row.transcription_engine,
        row.retention_days,
        row.created_at,
      ],
    ),
  );
  return inserted[0] ?? (await getRecordingRowByCall(row.call_id));
}

export function newRecordingRow({ id, callId, callLegId = null, callSessionId = null, settings, now = Date.now() }) {
  const nowIso = new Date(now).toISOString();
  return {
    id,
    call_id: callId,
    call_leg_id: callLegId || null,
    call_session_id: callSessionId || null,
    call_control_id: null,
    status: "starting",
    command_id: stableRecordingCommandId(callId),
    client_state: encodeClientState({ role: "recording", sessionId: callId, recordingId: id }),
    transcript_wanted: settings.transcriptsEnabled ? 1 : 0,
    transcript_status: "none",
    transcription_engine: settings.transcribeEngine || TRANSCRIBE_DEFAULT_MODEL,
    retention_days: settings.retentionDays,
    paused_hold: 0,
    paused_manual: 0,
    started_at: null,
    created_at: nowIso,
    updated_at: nowIso,
  };
}
