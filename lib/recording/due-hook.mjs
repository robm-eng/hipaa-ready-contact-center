// Due hook beside the history writer: refreshes the recording settings into
// the Center record (recording:settings) and runs the every-minute recording
// job. It works in the site's sender process and in the hosted sender actor;
// env defaults come through defaultEnv(), never process.env inside an actor.
import { sql } from "../db.mjs";
import { defaultEnv } from "../env-default.mjs";
import { recordingRowsFromState } from "./call-rules.mjs";
import { insertRecordingRow, newRecordingRow } from "./calls.mjs";
import { getRecordingSettings } from "./settings.mjs";
import { runRecordingMinuteTick } from "./minute-job.mjs";

export const RECORDING_MINUTE_MS = 60 * 1000;
// The settings route and switch-off paths submit recording.settings directly,
// so the periodic refresh is only a once-a-minute safety net, not a 5 s poll.
export const RECORDING_SETTINGS_MS = 60 * 1000;

// Exactly the four call-time values the Center record holds. Notice text is
// only carried when recording and the notice are both on.
export function recordingSettingsRecord(settings) {
  const recordCalls = Boolean(settings?.recordCalls);
  return {
    recordCalls,
    noticeText: recordCalls && settings?.noticeEnabled ? String(settings?.noticeText ?? "") : "",
  };
}

function warn(logger, name, error) {
  try {
    logger?.warn?.(name, {
      code: error?.code ?? null,
      status: error?.status ?? 0,
      message: String(error?.message ?? "failed").slice(0, 160),
    });
  } catch {
    // A logger can never block the sender.
  }
}

export function createRecordingDueHook({
  submit,
  read = null,
  pendingRows = null,
  env = () => defaultEnv(),
  clock = Date.now,
  storage = null,
  fetchImpl,
  client = null,
  transcribe = null,
  transcribeNext = null,
  minuteMs = RECORDING_MINUTE_MS,
  settingsMs = RECORDING_SETTINGS_MS,
  logger = console,
} = {}) {
  if (typeof submit !== "function") throw new TypeError("createRecordingDueHook needs submit");
  let lastSettingsAt = -Infinity;
  let lastMinuteAt = -Infinity;
  let lastSettingsKey = null;
  let pendingMinute = false;
  let minuteFailures = 0;
  let minuteFailureNextAt = null;
  let lastErrorKey = null;
  const rowSynced = new Map();
  const rowSeen = new Set();

  function warnStateChange(name, error) {
    const message = String(error?.message ?? "failed").slice(0, 160);
    const key = `${name}|${message}|${error?.code ?? ""}|${error?.status ?? 0}`;
    if (key === lastErrorKey) return;
    lastErrorKey = key;
    warn(logger, name, error);
  }

  function recordMinuteFailure(now, name, error) {
    minuteFailures += 1;
    const base = Math.max(1, minuteMs);
    const cap = Math.max(base, 60 * 60 * 1000);
    const delay = Math.min(cap, base * 2 ** Math.min(minuteFailures - 1, 30));
    minuteFailureNextAt = now + delay;
    pendingMinute = true;
    warnStateChange(name, error);
  }

  function resetMinuteFailure() {
    minuteFailures = 0;
    minuteFailureNextAt = null;
    lastErrorKey = null;
  }

  function envNow() {
    return typeof env === "function" ? env() : env;
  }

  // The Answer turn mints the recording id on the call and the start command;
  // this due work writes the call_recordings row beside the call path. Answer
  // never waits for this database write, and a webhook that loses the race
  // creates the same row from its client_state.
  async function syncRows(now) {
    let rows = [];
    try {
      if (typeof pendingRows === "function") rows = await pendingRows();
      else if (typeof read === "function") rows = recordingRowsFromState(await read());
    } catch (error) {
      warn(logger, "recording_rows_read_failed", error);
      return;
    }
    if (!Array.isArray(rows) || rows.length === 0) return;
    let settings = null;
    const nowIso = new Date(now).toISOString();
    for (const row of rows) {
      if (!row || typeof row.id !== "string" || !row.id || !row.callId) continue;
      if (!rowSeen.has(row.id)) {
        rowSeen.add(row.id);
        // A new recording resets any minute-tick SQL backoff.
        resetMinuteFailure();
      }
      const signature = [
        row.status ?? "",
        row.staffPaused ? "1" : "0",
        row.holdPaused ? "1" : "0",
        row.startedAt ?? "",
        row.callEnded ? "1" : "0",
        row.callLegId ?? "",
        row.callSessionId ?? "",
      ].join("|");
      if (rowSynced.get(row.id) === signature) continue;
      try {
        if (!settings) {
          try {
            settings = await getRecordingSettings(envNow());
          } catch {
            settings = null;
          }
        }
        await insertRecordingRow(
          newRecordingRow({
            id: row.id,
            callId: row.callId,
            callLegId: row.callLegId ?? row.callControlId ?? null,
            callSessionId: row.callSessionId ?? row.callId ?? null,
            settings: settings ?? { transcriptsEnabled: false, retentionDays: 30 },
            now,
          }),
        );
        const status =
          row.status === "on"
            ? "recording"
            : row.status === "paused"
              ? "paused"
              : row.status === "starting"
                ? "starting"
                : row.status === "failed"
                  ? "failed"
                  : null;
        await sql(
          `update call_recordings
           set status = coalesce($1, status),
               paused_hold = $2,
               paused_manual = $3,
               started_at = coalesce($4, started_at),
               call_control_id = coalesce($5, call_control_id),
               call_ended_at = case when $6 = 1 then coalesce(call_ended_at, $7) else call_ended_at end,
               call_leg_id = coalesce(call_leg_id, $8),
               call_session_id = coalesce(call_session_id, $9),
               updated_at = $10
           where id = $11 and status in ('starting', 'recording', 'paused')`,
          [
            status,
            row.holdPaused ? 1 : 0,
            row.staffPaused ? 1 : 0,
            row.startedAt ?? null,
            row.callControlId ?? null,
            row.callEnded ? 1 : 0,
            nowIso,
            row.callLegId ?? row.callControlId ?? null,
            row.callSessionId ?? row.callId ?? null,
            nowIso,
            row.id,
          ],
        );
        rowSynced.set(row.id, signature);
      } catch (error) {
        warn(logger, "recording_row_save_failed", error);
      }
    }
  }

  async function refreshSettings(now) {
    lastSettingsAt = now;
    let settings;
    try {
      settings = await getRecordingSettings(envNow());
    } catch (error) {
      warn(logger, "recording_settings_refresh_failed", error);
      return null;
    }
    const record = recordingSettingsRecord(settings);
    const key = `${record.recordCalls ? "1" : "0"}:${record.noticeText}`;
    if (key === lastSettingsKey) return record;
    try {
      await submit({
        type: "recording.settings",
        internal: true,
        recordCalls: record.recordCalls,
        noticeText: record.noticeText,
      });
      lastSettingsKey = key;
    } catch (error) {
      warn(logger, "recording_settings_record_failed", error);
    }
    return record;
  }

  async function recordingRowsExist() {
    const rows = await sql(
      "select 1 as found from call_recordings where status != 'deleted' limit 1",
    );
    return rows.length > 0;
  }

  async function hasRecordingRows() {
    try {
      return await recordingRowsExist();
    } catch (error) {
      warnStateChange("recording_minute_check_failed", error);
      return true;
    }
  }

  async function hook(nowArg) {
    const now = Number.isFinite(Number(nowArg)) ? Number(nowArg) : Number(clock());
    await syncRows(now);
    let settings = null;
    if (now - lastSettingsAt >= settingsMs) {
      settings = await refreshSettings(now);
    }
    let tick = null;
    const due =
      minuteFailureNextAt !== null
        ? now >= minuteFailureNextAt
        : now - lastMinuteAt >= minuteMs;
    if (due) {
      lastMinuteAt = now;
      try {
        tick = await runRecordingMinuteTick({
          now,
          env: envNow(),
          storage,
          fetchImpl,
          client,
          transcribe,
          transcribeNext,
        });
      } catch (error) {
        recordMinuteFailure(now, "recording_minute_failed", error);
      }
      if (!minuteFailureNextAt) {
        try {
          pendingMinute = await recordingRowsExist();
          resetMinuteFailure();
        } catch (error) {
          recordMinuteFailure(now, "recording_minute_check_failed", error);
        }
      }
    }
    return { ok: true, settings, tick };
  }

  // Keeps the sender awake only while recording rows exist; the next wake is
  // scheduled for the next minute tick, not every sender interval.
  hook.hasWork = () => pendingMinute;
  hook.nextAt = (nowArg) => {
    if (!pendingMinute) return null;
    const now = Number.isFinite(Number(nowArg)) ? Number(nowArg) : Number(clock());
    if (minuteFailureNextAt !== null) return Math.max(now + 1000, minuteFailureNextAt);
    return Math.max(now + 1000, lastMinuteAt + minuteMs);
  };
  hook.refreshSettings = (nowArg) => {
    const now = Number.isFinite(Number(nowArg)) ? Number(nowArg) : Number(clock());
    lastSettingsKey = null;
    return refreshSettings(now);
  };
  hook.checkPending = async () => {
    pendingMinute = await hasRecordingRows();
    return pendingMinute;
  };
  hook.syncRows = async (nowArg) => {
    const now = Number.isFinite(Number(nowArg)) ? Number(nowArg) : Number(clock());
    await syncRows(now);
  };
  hook.failed = () => minuteFailureNextAt !== null;
  return hook;
}
