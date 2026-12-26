import { useEffect, useRef, useState } from "react";
import { request } from "./useDesk";
import { Box, State } from "./Kit";
import { hasPermission, viewerPermissions } from "../../lib/access.mjs";
import Dialog, { Portal } from "../menu/Dialog";

// Plain words for the live call state. The call payload carries
// recording: null | {status, staff_paused, hold_paused} where status is one
// of starting, on, paused, stopping, ended or failed.
export function recordingStatusLabel(recording) {
  const status = recording?.status || "none";
  if (status === "starting") return "Starting recording";
  if (status === "on") return "Recording";
  if (status === "paused") {
    return recording?.hold_paused && !recording?.staff_paused
      ? "Paused on hold"
      : "Paused";
  }
  if (status === "stopping") return "Stopping recording";
  if (status === "ended") return "Recording ended";
  return "Not recorded";
}

function historyLabel(status) {
  if (status === "starting") return "Starting recording";
  if (status === "recording") return "Recording";
  if (status === "paused") return "Paused";
  if (status === "completed") return "Recorded";
  if (status === "deleted") return "Deleted";
  return "Not recorded";
}

export function formatClock(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${minutes}:${String(secs).padStart(2, "0")}`;
}

// Start the call recording from a transcript line. The player has
// preload="none" until someone presses a line.
export function playFromTurn(audio, seconds) {
  if (!audio) return;
  const at = Math.max(0, Number(seconds) || 0);
  try {
    audio.currentTime = at;
    const started = audio.play?.();
    if (started && typeof started.catch === "function") started.catch(() => {});
  } catch {}
}

// Admin-only recording settings, shown in Setup. No bucket means recording
// cannot be turned on; the page says so plainly.
export function RecordingSettings({ d, contact }) {
  const tell = contact || "the person who installed this system";
  const [settings, setSettings] = useState(null);
  const [form, setForm] = useState(null);
  const [failures, setFailures] = useState([]);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let alive = true;
    request("/api/recordings/settings")
      .then((data) => {
        if (!alive) return;
        setSettings(data.settings);
        setForm(data.settings);
      })
      .catch(() => {});
    request("/api/recordings")
      .then((data) => {
        if (!alive) return;
        setFailures((data.recordings || []).filter((r) => r.status === "failed").slice(0, 3));
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);
  if (!form) return null;
  const change = (patch) => {
    setForm((prev) => ({ ...prev, ...patch }));
    setMessage("");
    setError("");
  };
  const save = async (event) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const data = await request("/api/recordings/settings", {
        recordCalls: Boolean(form.recordCalls),
        noticeEnabled: Boolean(form.noticeEnabled),
        noticeText: form.noticeText,
        transcriptsEnabled: Boolean(form.transcriptsEnabled),
        retentionDays: Number(form.retentionDays),
      });
      setSettings(data.settings);
      setForm(data.settings);
      setMessage("Recording settings saved.");
      try {
        d?.refresh?.();
      } catch {}
    } catch (e) {
      setError(e?.detail || e?.message || "Recording settings could not be saved.");
    } finally {
      setBusy(false);
    }
  };
  const canRecord = Boolean(settings?.canRecord);
  return (
    <Box title="Call recording" className="recording-settings">
      {!canRecord && (
        <div className="notice alert" role="alert">
          Recording isn't set up on this system yet. Tell {tell}.
        </div>
      )}
      {failures.length > 0 && (
        <div className="notice alert" role="alert">
          <strong>Recording warning</strong>
          {failures.map((item) => (
            <p key={item.id}>
              A recording was not saved: {item.failure_reason || "Recording failed."}
            </p>
          ))}
        </div>
      )}
      <form className="field-rows" onSubmit={save}>
        <label className="check">
          <input
            type="checkbox"
            checked={Boolean(form.recordCalls)}
            disabled={!canRecord}
            onChange={(e) => change({ recordCalls: e.target.checked })}
          />
          <span>Record calls</span>
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={Boolean(form.noticeEnabled)}
            disabled={!canRecord}
            onChange={(e) => change({ noticeEnabled: e.target.checked })}
          />
          <span>Play a caller notice before staff are offered the call</span>
        </label>
        <label>
          <span>Caller notice wording</span>
          <input
            value={form.noticeText || ""}
            disabled={!canRecord || !form.noticeEnabled}
            maxLength={400}
            onChange={(e) => change({ noticeText: e.target.value })}
          />
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={Boolean(form.transcriptsEnabled)}
            disabled={!canRecord}
            onChange={(e) => change({ transcriptsEnabled: e.target.checked })}
          />
          <span>Make transcripts</span>
        </label>
        <label>
          <span>Keep recordings for</span>
          <span className="recording-days">
            <input
              type="number"
              min="1"
              max="365"
              inputMode="numeric"
              value={form.retentionDays ?? 30}
              disabled={!canRecord}
              onChange={(e) => change({ retentionDays: e.target.value })}
            />
            <span>days</span>
          </span>
        </label>
        <div className="line">
          <button className="primary" disabled={busy || (!canRecord && form.recordCalls)}>
            Save recording settings
          </button>
        </div>
        <div role="status">{message}</div>
        {error && (
          <p className="call-error" role="alert">
            {error}
          </p>
        )}
      </form>
    </Box>
  );
}

// Call-stage status from what Telnyx accepted (never from the button press).
// The call payload carries the live recording state; no extra fetch here.
export function RecordingStatus({ d, call = null, recording: recordingProp, callId: callIdProp }) {
  const recording = recordingProp !== undefined ? recordingProp : call?.recording ?? null;
  const callId = call?.id ?? callIdProp ?? "";
  const status = recording?.status || "none";
  const pausedByStaff = Boolean(recording?.staff_paused);
  const live = status === "starting" || status === "on" || status === "paused";
  // The button follows what Telnyx accepted: Pausing until record_pause is
  // accepted (status paused), then Resume recording. A resume in flight shows
  // Resuming until Telnyx accepts it and the status returns to on.
  const pausing = pausedByStaff && status !== "paused";
  const resuming =
    !pausedByStaff &&
    status === "paused" &&
    !recording?.hold_paused &&
    recording?.wanted === false;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const toggle = async () => {
    if (!callId) return;
    const paused = !pausedByStaff;
    setBusy(true);
    setError("");
    try {
      const result = await request("/api/recordings/pause", { callId, paused });
      // During starting the wish is saved and applied once Telnyx accepts the
      // start, so an "accepted: false" answer there is not an error.
      if (result?.accepted === false && status !== "starting") {
        setError("The phone system did not accept the change. The status shown is unchanged.");
      }
      try {
        d?.refresh?.();
      } catch {}
    } catch (e) {
      setError(e?.detail || e?.message || "Recording pause could not be confirmed.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <span className="rec-state" data-recording={status}>
      <State tone={status === "on" ? "live" : status === "paused" ? "held" : ""}>
        {recordingStatusLabel(recording)}
      </State>
      {live && (
        <button
          type="button"
          disabled={busy || pausing || resuming}
          aria-pressed={pausedByStaff && !pausing}
          onClick={toggle}
        >
          {pausing
            ? "Pausing"
            : resuming
              ? "Resuming"
              : pausedByStaff
                ? "Resume recording"
                : "Pause recording"}
        </button>
      )}
      {error && (
        <span className="call-error" role="alert">
          {error}
        </span>
      )}
    </span>
  );
}

// Transcript speaker: the caller's name when it is known, plain Caller
// otherwise, and Staff for our side. No colon after the label.
export function transcriptSpeaker(speaker, caller = "") {
  if (speaker !== "caller") return "Staff";
  const name = String(caller ?? "").trim();
  return name && name !== "Unknown caller" ? name : "Caller";
}

// Pure markup for one call's saved recording and transcript.
export function RecordingHistoryBody({
  recording,
  transcript = null,
  caller = "",
  canDelete = false,
  busy = false,
  error = "",
  onShowTranscript,
  onDelete,
}) {
  const audioRef = useRef(null);
  const status = recording.status;
  return (
    <div className="recording-history">
      <div className="recording-head">
        <strong>Recording</strong>{" "}
        <State tone={status === "completed" ? "live" : status === "failed" ? "held" : ""}>
          {historyLabel(status)}
        </State>
        {recording.duration_seconds != null && (
          <span className="quiet">{formatClock(recording.duration_seconds)}</span>
        )}
      </div>
      {status === "failed" && recording.failure_reason && (
        <p className="quiet" role="status">
          {recording.failure_reason}
        </p>
      )}
      {recording.playable && (
        <audio
          ref={audioRef}
          controls
          preload="none"
          src={"/api/recordings/" + encodeURIComponent(recording.id) + "/playback"}
          aria-label="Call recording"
        />
      )}
      {recording.transcript_available && !transcript && (
        <button
          type="button"
          className="recording-show"
          disabled={busy}
          onClick={onShowTranscript}
        >
          Show transcript
        </button>
      )}
      {recording.transcript_status === "pending" && (
        <span className="quiet">Transcript pending</span>
      )}
      {transcript && (
        <ol className="transcript" aria-label="Transcript">
          {(transcript.turns || []).map((turn, index) => (
            <li key={index}>
              <button
                type="button"
                className="transcript-line"
                onClick={() => playFromTurn(audioRef.current, turn.start)}
              >
                <span className="transcript-who">
                  <span className="transcript-time">{formatClock(turn.start)}</span>
                  <strong>{transcriptSpeaker(turn.speaker, caller)}</strong>
                </span>
                <span className="transcript-text">{turn.text}</span>
              </button>
            </li>
          ))}
        </ol>
      )}
      {canDelete && status !== "deleted" && (
        <div className="line recording-actions">
          <button
            type="button"
            className="recording-delete"
            disabled={busy}
            onClick={onDelete}
          >
            Delete recording
          </button>
        </div>
      )}
      {error && (
        <p className="call-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

// Last check before a recording and its transcript are deleted for good.
export function DeleteRecordingDialog({
  busy = false,
  error = "",
  onCancel,
  onConfirm,
}) {
  return (
    <Dialog
      title="Delete recording?"
      onClose={busy ? undefined : onCancel}
      actions={
        <>
          <button type="button" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
          <button
            type="button"
            className="danger"
            onClick={onConfirm}
            disabled={busy}
          >
            {busy ? "Deleting…" : "Delete recording"}
          </button>
        </>
      }
    >
      <p>Delete this recording and its transcript for good?</p>
      {error && (
        <p className="call-error" role="alert">
          {error}
        </p>
      )}
    </Dialog>
  );
}

// Call-history recorder block: state, player, transcript and (admin only) delete.
export function RecordingHistory({ d, callId, caller = "" }) {
  const [recording, setRecording] = useState(null);
  const [loaded, setLoaded] = useState(false);
  const [transcript, setTranscript] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const viewer = d.state?.viewer;
  const permissions = viewerPermissions(viewer);
  const canDelete = hasPermission(permissions, "recording:manage");
  const canListen = hasPermission(permissions, "recording:listen");
  useEffect(() => {
    let alive = true;
    if (!canListen) {
      setLoaded(true);
      return;
    }
    request("/api/recordings?callId=" + encodeURIComponent(callId))
      .then((data) => {
        if (alive) {
          setRecording((data.recordings || [])[0] || null);
          setLoaded(true);
        }
      })
      .catch(() => alive && setLoaded(true));
    return () => {
      alive = false;
    };
  }, [callId, canListen]);
  if (!loaded || !recording) return null;
  const showTranscript = async () => {
    setBusy(true);
    setError("");
    try {
      const data = await request("/api/recordings/" + encodeURIComponent(recording.id) + "/transcript");
      setTranscript(data.transcript);
    } catch (e) {
      setError(e?.detail || e?.message || "Transcript could not be loaded.");
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    setBusy(true);
    setError("");
    try {
      const data = await request("/api/recordings/" + encodeURIComponent(recording.id) + "/delete", {});
      setRecording(data.recording);
      setTranscript(null);
      setConfirming(false);
      try {
        d?.refresh?.();
      } catch {}
    } catch (e) {
      setError(e?.detail || e?.message || "Recording could not be deleted.");
    } finally {
      setBusy(false);
    }
  };
  const cancelDelete = () => {
    if (busy) return;
    setConfirming(false);
    setError("");
  };
  const askDelete = () => {
    setError("");
    setConfirming(true);
  };
  return (
    <>
      <RecordingHistoryBody
        recording={recording}
        transcript={transcript}
        caller={caller}
        canDelete={canDelete}
        busy={busy}
        error={confirming ? "" : error}
        onShowTranscript={showTranscript}
        onDelete={askDelete}
      />
      {confirming && (
        <Portal>
          <DeleteRecordingDialog
            busy={busy}
            error={error}
            onCancel={cancelDelete}
            onConfirm={remove}
          />
        </Portal>
      )}
    </>
  );
}
