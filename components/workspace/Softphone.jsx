"use client";
import { useState } from "react";
import { State } from "./Kit";
import { useSoftphone } from "./SoftphoneHook";
import { supervisionModeLabel } from "../supervision/wire.mjs";
import "./Softphone.css";

const VIEWS = {
  idle: {
    label: "Phone off",
    tone: "held",
    heading: "Start the phone",
    body: "Start the phone in this tab to take and make calls. Your browser will ask to use your microphone.",
    action: "Start phone",
    actionKind: "activate",
  },
  starting: {
    label: "Starting",
    tone: "ringing",
    heading: "Starting phone",
    body: "Saving your phone status. Calls ring here in a moment.",
  },
  ready: {
    label: "Ready",
    tone: "live",
    heading: "Ready for calls",
    body: "The phone is on. Calls will ring here.",
  },
  "mic-blocked": {
    label: "Microphone blocked",
    tone: "alert",
    heading: "Microphone blocked",
    body: "Allow the microphone in your browser's site settings, then click Try again.",
    action: "Try again",
    actionKind: "activate",
  },
  "no-mic": {
    label: "No microphone",
    tone: "alert",
    heading: "No microphone found",
    body: "Connect a headset or microphone, then click Try again.",
    action: "Try again",
    actionKind: "activate",
  },
  return: {
    label: "Return to call",
    tone: "held",
    heading: "You are still on a call",
    body: "Your call is still open. Choose Return to call to get back in.",
    action: "Return to call",
    actionKind: "returnToCall",
  },
  connecting: {
    label: "Connecting",
    tone: "ringing",
    heading: "Joining the call",
    body: "Connecting your phone now.",
  },
  listening: {
    label: "Listening",
    tone: "live",
    heading: "Listening",
    body: "You hear the call. The caller cannot hear you.",
  },
  connected: {
    label: "Connected",
    tone: "live",
    heading: "Connected",
    body: "Sound is on both ways. Talk normally.",
  },
  reconnecting: {
    label: "Reconnecting",
    tone: "held",
    heading: "Reconnecting",
    body: "The connection dropped. Reconnecting now. Stay on this page.",
  },
  "other-tab": {
    label: "Another tab",
    tone: "held",
    heading: "Your phone is open in another tab",
    body: "Only one tab can take calls. Move the phone to this tab to use it here.",
    action: "Use it here",
    actionKind: "takeOver",
  },
};

// Plain description of a phone status for the header chip and setup panel.
export function phoneView(status, supervisionMode) {
  if (status === "listening" && supervisionMode) {
    const label = supervisionModeLabel(supervisionMode);
    return { ...VIEWS.listening, label, heading: label };
  }
  return VIEWS[status] || VIEWS.idle;
}

function clampLevel(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return n > 1 ? 1 : n;
}

function fmtMs(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) {
    return "—";
  }
  return Math.round(Number(value)) + " ms";
}

// One calm line for the workspace header. Pass onOpen to make it a button
// that opens the setup panel.
export function SoftphoneStatus({ phone, onOpen, expanded, supervisionMode }) {
  const status = phone?.status || "idle";
  const view = phoneView(status, supervisionMode);
  const level = clampLevel(phone?.level);
  const meterOn =
    phone?.mic === "granted" &&
    status !== "other-tab" &&
    status !== "idle" &&
    status !== "return";
  const content = (
    <>
      <State tone={view.tone}>{view.label}</State>
      {meterOn && (
        <span className="sp-chip-meter" aria-hidden="true">
          <span style={{ transform: "scaleX(" + level + ")" }} />
        </span>
      )}
    </>
  );
  if (typeof onOpen !== "function") {
    return (
      <span className="sp-chip" data-status={status}>
        {content}
      </span>
    );
  }
  return (
    <button
      type="button"
      className="sp-chip"
      data-status={status}
      onClick={onOpen}
      aria-expanded={Boolean(expanded)}
      aria-label={"Phone: " + view.label + ". Open phone setup."}
    >
      {content}
    </button>
  );
}

function DevicePicker({ phone, status }) {
  if (phone.mic !== "granted" || status === "other-tab" || status === "return")
    return null;
  const microphones = phone.devices?.microphones || [];
  const speakers = phone.devices?.speakers || [];
  const micValue = microphones.some((d) => d.id === phone.selectedMic)
    ? phone.selectedMic
    : "";
  const speakerValue = speakers.some((d) => d.id === phone.selectedSpeaker)
    ? phone.selectedSpeaker
    : "";
  return (
    <div className="sp-devices">
      <label>
        Microphone
        <select
          aria-label="Microphone"
          value={micValue}
          onChange={(event) => phone.chooseMic?.(event.target.value)}
        >
          <option value="">Default microphone</option>
          {microphones.map((device) => (
            <option key={device.id} value={device.id}>
              {device.label}
            </option>
          ))}
        </select>
      </label>
      <label>
        Speaker
        <select
          aria-label="Speaker"
          value={speakerValue}
          onChange={(event) => phone.chooseSpeaker?.(event.target.value)}
        >
          <option value="">Default speaker</option>
          {speakers.map((device) => (
            <option key={device.id} value={device.id}>
              {device.label}
            </option>
          ))}
        </select>
      </label>
    </div>
  );
}

function LevelMeter({ phone, status }) {
  if (phone.mic !== "granted" || status === "other-tab" || status === "return")
    return null;
  const level = clampLevel(phone.level);
  const percent = Math.round(level * 100);
  return (
    <div className="sp-level-row">
      <span className="sp-label" id="sp-level-label">
        Mic level
      </span>
      <div
        className="sp-level"
        role="meter"
        aria-labelledby="sp-level-label"
        aria-valuemin="0"
        aria-valuemax="100"
        aria-valuenow={percent}
      >
        <span style={{ transform: "scaleX(" + level + ")" }} />
      </div>
    </div>
  );
}

function CallStats({ phone, status }) {
  if (!["connecting", "connected", "reconnecting"].includes(status)) return null;
  const stats = phone.stats || {};
  return (
    <dl className="sp-stats" aria-label="Call sound">
      <div>
        <dt>Delay</dt>
        <dd>{fmtMs(stats.rttMs)}</dd>
      </div>
      <div>
        <dt>Buffer</dt>
        <dd>{fmtMs(stats.bufferMs)}</dd>
      </div>
      <div>
        <dt>Lost</dt>
        <dd>{Number.isFinite(Number(stats.lost)) ? Number(stats.lost) : 0}</dd>
      </div>
    </dl>
  );
}

// Short setup panel: one plain state, one clear action, device choice, level
// and live call numbers. Version 1 has no mute, hold, keypad or transfer here.
export function SoftphonePanel({ phone, onClose }) {
  const status = phone?.status || "idle";
  const view = phoneView(status);
  const busy = Boolean(phone?.busy);
  const usesErrorAsBody = status === "mic-blocked" || status === "no-mic";
  const body =
    usesErrorAsBody && phone?.error ? phone.error : view.body;
  const showError =
    Boolean(phone?.error) &&
    !usesErrorAsBody &&
    status !== "other-tab" &&
    status !== "return";
  const runAction = () => {
    if (view.actionKind === "activate") phone?.activate?.();
    else if (view.actionKind === "takeOver") phone?.takeOver?.();
    else if (view.actionKind === "returnToCall") phone?.returnToCall?.();
  };
  return (
    <section className="sp-panel bar-panel" aria-label="Phone setup" data-status={status}>
      <div className="between sp-head">
        <strong>Phone</strong>
        <State tone={view.tone}>{view.label}</State>
      </div>
      <div className="sp-body">
        <p className="sp-heading">{view.heading}</p>
        <p
          className={usesErrorAsBody ? "sp-msg alert" : "sp-msg"}
          role={usesErrorAsBody ? "alert" : undefined}
        >
          {body}
        </p>
        {showError && (
          <p className="sp-msg alert" role="alert">
            {phone.error}
          </p>
        )}
        {phone?.notice && status !== "other-tab" && (
          <p className="sp-msg note" role="status">
            {phone.notice}
          </p>
        )}
        {view.action && (
          <button
            type="button"
            className="primary sp-action"
            onClick={runAction}
            disabled={busy}
            aria-busy={busy || undefined}
          >
            {busy ? "Starting…" : view.action}
          </button>
        )}
      </div>
      <DevicePicker phone={phone} status={status} />
      <LevelMeter phone={phone} status={status} />
      <CallStats phone={phone} status={status} />
      {typeof onClose === "function" && (
        <div className="sp-foot">
          <button type="button" className="text" onClick={onClose}>
            Close
          </button>
        </div>
      )}
    </section>
  );
}

// Self-contained widget: a compact header item that opens the setup panel.
function SoftphoneWithOwnHook({
  defaultOpen = false,
  agentId = null,
  onCallEnded,
}) {
  const phone = useSoftphone({ agentId, onCallEnded });
  const [open, setOpen] = useState(Boolean(defaultOpen));
  return (
    <div className="sp">
      <SoftphoneStatus
        phone={phone}
        onOpen={() => setOpen((value) => !value)}
        expanded={open}
      />
      {open && (
        <SoftphonePanel phone={phone} onClose={() => setOpen(false)} />
      )}
    </div>
  );
}

export default function Softphone(props = {}) {
  if (props.phone) {
    const { phone, defaultOpen = false, showPanel = true } = props;
    if (!showPanel) {
      return <SoftphoneStatus phone={phone} onOpen={props.onOpen} expanded={props.expanded} />;
    }
    return (
      <div className="sp">
        <SoftphoneStatus
          phone={phone}
          onOpen={props.onOpen}
          expanded={props.expanded}
        />
        <SoftphonePanel phone={phone} onClose={props.onClose} />
      </div>
    );
  }
  return (
    <SoftphoneWithOwnHook
      defaultOpen={props.defaultOpen}
      agentId={props.agentId}
      onCallEnded={props.onCallEnded}
    />
  );
}
