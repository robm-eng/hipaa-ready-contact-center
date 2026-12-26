// Test fixture for recording row lifecycle tests. Production starts
// recordings through the Center answer turn and due hook; these tests only
// need a call_recordings row in the accepted or failed state.
import { sql } from "../../lib/db.mjs";
import { newId } from "../../lib/ids.mjs";
import {
  insertRecordingRow,
  newRecordingRow,
  recordingShape,
} from "../../lib/recording/calls.mjs";
import {
  getRecordingSettings,
  recordingExpiresAt,
} from "../../lib/recording/settings.mjs";

export async function startTestRecording({
  callId,
  customerCallControlId = null,
  callLegId = null,
  callSessionId = null,
  env = process.env,
  settings: settingsOverride = null,
  now = Date.now(),
  failStart = false,
} = {}) {
  if (!callId) return { skipped: true, reason: "missing_call_leg" };
  const settings = settingsOverride || (await getRecordingSettings(env));
  if (!settings.recordCalls) return { skipped: true, reason: "recording_off" };
  const existing = await sql(
    "select * from call_recordings where call_id = $1 and status != 'deleted' limit 1",
    [callId],
  );
  if (existing[0]) {
    return {
      skipped: true,
      reason: "already_started",
      recording: recordingShape(existing[0]),
    };
  }
  const row = newRecordingRow({
    id: newId("rec"),
    callId,
    callLegId,
    callSessionId,
    settings,
    now,
  });
  const saved = await insertRecordingRow(row);
  const rowId = saved?.id ?? row.id;
  if (failStart) {
    const nowIso = new Date(now).toISOString();
    const expires = recordingExpiresAt(settings.retentionDays, now);
    await sql(
      `update call_recordings
       set status = 'failed', failure_reason = $1, expires_at = $2, updated_at = $3
       where id = $4`,
      [
        "Recording could not start. The call was not affected.",
        expires,
        nowIso,
        rowId,
      ],
    );
    const failed = await sql("select * from call_recordings where id = $1", [rowId]);
    return { ok: false, failed: true, recording: recordingShape(failed[0]) };
  }
  const nowIso = new Date(now).toISOString();
  await sql(
    `update call_recordings
     set status = 'recording', started_at = $1, call_control_id = $2, updated_at = $1
     where id = $3`,
    [nowIso, customerCallControlId || null, rowId],
  );
  const live = await sql("select * from call_recordings where id = $1", [rowId]);
  return { ok: true, recording: recordingShape(live[0]) };
}
