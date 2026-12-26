"use client";

import { useEffect, useState } from "react";
import { visibleText } from "./workspace/model.mjs";
import {
  SAMPLE_555_WARNING,
  endpointForMode,
  isRealEndpoint,
  isSample555,
  isSampleEndpoint,
  normalizePhoneInput,
} from "../lib/phone.mjs";

const FLOW = ["initiating", "agent_ringing", "agent_answered", "customer_dialing", "bridged", "held", "transferred", "ended"];

const CLINICIAN_ROUTES = [
  {
    method: "POST",
    path: "/api/clinician/calls",
    body: '{"action":"start-call","clinicianId":"clin_dana","patientNumber":"+14155550181","patientLabel":"Jordan Alvarez"}',
    purpose: "Rings the clinician phone or SIP endpoint first, then dials the patient, then bridges.",
  },
  {
    method: "POST",
    path: "/api/clinician/calls",
    body: '{"action":"call-status","callId":"call_..."}',
    purpose: "Returns the call state and legs for the mobile app.",
  },
  {
    method: "POST",
    path: "/api/messages",
    body: '{"action":"send-message","clinicianId":"clin_dana","patientNumber":"+14155550181","body":"..."}',
    purpose: "Sends a clinician SMS on U.S. messaging.",
  },
  {
    method: "POST",
    path: "/api/messages",
    body: '{"action":"list-thread","threadId":"thr_..."}',
    purpose: "Lists messages and delivery states for a thread.",
  },
  {
    method: "POST",
    path: "/api/telnyx/messaging/webhook",
    body: "Telnyx signed webhook",
    purpose: "Inbound messages and delivery receipts. Same signature and duplicate-event rules as the voice webhook.",
  },
];

async function api(path, options) {
  const response = await fetch(path, {
    ...options,
    headers: { "Content-Type": "application/json", ...(options?.headers || {}) },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || "Request failed");
  return data;
}

function statusPill(status) {
  if (status === "failed") return "pill busy";
  if (status === "delivered" || status === "received" || status === "Available") return "pill live";
  if (status === "queued" || status === "away") return "pill away";
  return "pill";
}

export default function ClinicianConsole({ state, refresh }) {
  const snapshot = state.snapshot;
  const isLive = state.mode === "live";
  const clinicians = (snapshot.agents ?? []).filter((agent) => agent.kind === "clinician");
  const contacts = snapshot.contacts ?? [];
  const [clinicianId, setClinicianId] = useState(clinicians[0]?.id ?? "");
  const [patientNumber, setPatientNumber] = useState(
    isLive ? "" : contacts[0]?.number ?? "+14155550181",
  );
  const [patientLabel, setPatientLabel] = useState(
    isLive ? "" : contacts[0]?.label ?? "Jordan Alvarez",
  );
  const [endpointType, setEndpointType] = useState("pstn");
  const [endpointValue, setEndpointValue] = useState("");
  const [endpointTouched, setEndpointTouched] = useState(false);
  const [threads, setThreads] = useState([]);
  const [activeThreadId, setActiveThreadId] = useState("");
  const [activeThread, setActiveThread] = useState(null);
  const [messageBody, setMessageBody] = useState("Sample care-team message — fictional demo.");
  const [notice, setNotice] = useState("");
  const [warning, setWarning] = useState("");

  const selectedId = clinicianId || clinicians[0]?.id || "";
  const clinician = clinicians.find((item) => item.id === selectedId) ?? clinicians[0] ?? null;
  const savedEndpointIsSample = isLive && isSampleEndpoint(clinician?.endpoint_value);
  const showSample555Warning =
    (isLive && isSample555(clinician?.endpoint_value)) ||
    (isLive && isSample555(normalizePhoneInput(endpointValue)));
  const showSampleEndpointWarning =
    isLive && savedEndpointIsSample && !isSample555(clinician?.endpoint_value);
  const showPatient555Warning =
    isLive && isSample555(normalizePhoneInput(patientNumber));

  const clinicianCalls = (snapshot.calls ?? []).filter((call) => call.agent_id === selectedId);
  const activeCall = clinicianCalls.find((call) => !["ended", "transferred"].includes(call.state));
  const wrapCall = clinicianCalls.find(
    (call) => ["ended", "transferred"].includes(call.state) && !call.disposition,
  );
  const shownCall = activeCall || wrapCall;

  useEffect(() => {
    const found = clinicians.find((item) => item.id === selectedId);
    if (!found) return;
    setEndpointType(found.endpoint_type);
    if (endpointTouched) return;
    setEndpointValue(endpointForMode({ mode: state.mode, endpoint: found.endpoint_value }));
  }, [selectedId, clinician?.endpoint_value, clinician?.endpoint_type, state.mode, endpointTouched]);

  async function loadThreads() {
    const data = await api("/api/messages?kind=clinician");
    setThreads(data.threads ?? []);
  }

  async function loadThread(threadId) {
    if (!threadId) {
      setActiveThread(null);
      return;
    }
    const data = await api(`/api/messages?threadId=${encodeURIComponent(threadId)}`);
    setActiveThread(data.thread ?? null);
  }

  useEffect(() => {
    loadThreads().catch((error) => setNotice(error.message));
  }, []);

  useEffect(() => {
    if (activeThreadId) loadThread(activeThreadId).catch(() => {});
    else setActiveThread(null);
  }, [activeThreadId]);

  useEffect(() => {
    const timer = setInterval(() => {
      loadThreads().catch(() => {});
      if (activeThreadId) loadThread(activeThreadId).catch(() => {});
    }, 2000);
    return () => clearInterval(timer);
  }, [activeThreadId]);

  async function run(fn) {
    setNotice("");
    try {
      await fn();
      await refresh();
    } catch (error) {
      setNotice(error.message);
    }
  }

  async function saveClinicianPhone() {
    setNotice("");
    setWarning("");
    const normalized = normalizePhoneInput(endpointValue);
    if (!normalized) {
      setWarning("Enter the clinician's real phone number first.");
      return;
    }
    if (isLive && isSample555(normalized)) {
      setWarning(SAMPLE_555_WARNING);
      return;
    }
    if (isLive && isSampleEndpoint(normalized)) {
      setWarning("Enter a real phone or SIP endpoint before calling.");
      return;
    }
    if (!isRealEndpoint(normalized)) {
      setWarning("Enter a real phone number or a SIP URI starting with sip:.");
      return;
    }
    setEndpointValue(normalized);
    await run(async () => {
      await api("/api/agent", {
        method: "POST",
        body: JSON.stringify({
          agentId: selectedId,
          endpointType: normalized.toLowerCase().startsWith("sip:") ? "sip" : "pstn",
          endpointValue: normalized,
        }),
      });
      setEndpointTouched(false);
    });
  }

  async function startCall() {
    setNotice("");
    setWarning("");
    if (isLive && isSample555(clinician?.endpoint_value)) {
      setWarning(SAMPLE_555_WARNING);
      return;
    }
    if (isLive && isSampleEndpoint(clinician?.endpoint_value)) {
      setWarning("Save a real phone or SIP endpoint for this clinician first.");
      return;
    }
    if (isLive && !clinician?.endpoint_value) {
      setWarning("Save the clinician's real phone first.");
      return;
    }
    const normalizedPatient = normalizePhoneInput(patientNumber);
    if (!normalizedPatient) {
      setWarning("Enter the patient's real phone number first.");
      return;
    }
    if (isLive && isSample555(normalizedPatient)) {
      setWarning(SAMPLE_555_WARNING);
      return;
    }
    try {
      const result = await api("/api/clinician/calls", {
        method: "POST",
        body: JSON.stringify({
          action: "start-call",
          clinicianId: selectedId,
          patientNumber: normalizedPatient,
          patientLabel: patientLabel || "Patient",
        }),
      });
      if (result.call) {
        setNotice(
          `Ringing ${clinician?.display_name}'s ${clinician?.endpoint_type === "sip" ? "SIP endpoint" : "phone"} first, then ${patientLabel}. The conversation audio stays on that phone.`,
        );
      }
      await refresh();
    } catch (error) {
      setNotice(error.message);
    }
  }

  async function sendMessage() {
    setNotice("");
    setWarning("");
    try {
      const result = await api("/api/messages", {
        method: "POST",
        body: JSON.stringify({
          action: "send-message",
          clinicianId: selectedId,
          patientNumber,
          patientLabel,
          body: messageBody,
        }),
      });
      if (result.warning) setWarning(result.warning);
      if (result.error) setNotice(result.error);
      if (result.thread) {
        setActiveThreadId(result.thread.id);
        await loadThread(result.thread.id);
      }
      await loadThreads();
      if (result.thread) {
        setTimeout(() => {
          loadThreads().catch(() => {});
          loadThread(result.thread.id).catch(() => {});
        }, 500);
        setTimeout(() => {
          loadThreads().catch(() => {});
          loadThread(result.thread.id).catch(() => {});
        }, 1200);
      }
      if (result.ok) {
        setNotice(
          result.simulated
            ? "Sent in demo mode. A fictional sample reply will appear in the thread."
            : "Sent through the Telnyx Messaging API.",
        );
      }
    } catch (error) {
      setNotice(error.message);
    }
  }

  const isSip = clinician?.endpoint_type === "sip";

  return (
    <div className="stack">
      <div className="banner ok">
        Call audio happens on the clinician&apos;s phone or SIP desk phone. This screen is a control only — there is no microphone, speaker, or browser calling SDK.
      </div>
      {warning && <div className="banner warn">{warning}</div>}
      {notice && <div className="banner warn">{notice}</div>}

      <div className="grid-desktop">
        <section className="card stack">
          <h2>Clinician phone</h2>
          <p className="subtle">
            Clinician = the staff person making the call from their own phone. The phone that rings for this clinician is the agent leg.
          </p>
          <div className="field">
            <label htmlFor="ClinicianConsole1">Staff clinician</label>
            <select id="ClinicianConsole1"
              value={selectedId}
              onChange={(event) => {
                setEndpointTouched(false);
                setClinicianId(event.target.value);
                setNotice("");
              }}
            >
              {clinicians.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.display_name} · {item.role_label}
                </option>
              ))}
            </select>
          </div>
          <div className="row">
            <span className={statusPill(clinician?.status)}>{clinician?.status}</span>
            <span className="pill">
              {isSip ? "SIP endpoint · TLS + SRTP" : "PSTN callback · carrier hop"}
            </span>
            <span className="pill">SMS line {clinician?.assigned_number}</span>
          </div>
          {clinician?.status !== "Available" && !shownCall && (
            <button
              className="btn"
              onClick={() =>
                run(() =>
                  api("/api/agent", {
                    method: "POST",
                    body: JSON.stringify({ agentId: selectedId, status: "Available" }),
                  }),
                )
              }
            >
              Make clinician available
            </button>
          )}
          {isLive && showSample555Warning && (
            <div className="banner warn">{SAMPLE_555_WARNING}</div>
          )}
          {isLive && showSampleEndpointWarning && (
            <div className="banner warn">
              Replace the sample SIP endpoint with a real phone or SIP desk phone before calling.
            </div>
          )}
          <div className="field">
            <label htmlFor="ClinicianConsole2">Clinician phone type</label>
            <select id="ClinicianConsole2" value={endpointType} onChange={(event) => setEndpointType(event.target.value)}>
              <option value="sip">SIP desk phone — TLS + SRTP (preferred)</option>
              <option value="pstn">Regular phone callback — carrier hop</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor="ClinicianConsole3">{endpointType === "sip" ? "SIP URI" : "Real phone number"}</label>
            <input id="ClinicianConsole3"
              value={endpointValue}
              placeholder={isLive ? "Real phone number" : "+14155550111"}
              onChange={(event) => {
                setEndpointTouched(true);
                setEndpointValue(event.target.value);
              }}
            />
          </div>
          <button className="btn" onClick={saveClinicianPhone}>
            Save clinician phone
          </button>
          <p className="subtle" style={{ fontSize: 13 }}>
            There is no browser or mobile audio device. Telnyx rings this phone or SIP endpoint, then bridges it to the patient.
          </p>
        </section>

        <section className="stack">
          <div className="card stack">
            <h2>Call patient</h2>
            <p className="subtle">
              Call and bridge = ring the clinician phone first, then ring the patient phone, then connect them. Hold, mute, and hang up stay on the phone call.
            </p>
            <div className="field">
              <label htmlFor="ClinicianConsole4">Sample patient contact (demo)</label>
              <select id="ClinicianConsole4"
                value={patientNumber}
                onChange={(event) => {
                  const contact = contacts.find((item) => item.number === event.target.value);
                  setPatientNumber(event.target.value);
                  setPatientLabel(contact?.label ?? "Patient");
                }}
              >
                <option value="">Choose a phone number</option>
                {contacts.map((contact) => (
                  <option key={contact.id} value={contact.number}>
                    {contact.label} · {contact.number}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label htmlFor="ClinicianConsole5">Patient phone number</label>
              <input id="ClinicianConsole5"
                value={patientNumber}
                placeholder={isLive ? "Real phone number" : "+14155550181"}
                onChange={(event) => {
                  setPatientNumber(event.target.value);
                  const contact = contacts.find((item) => item.number === event.target.value);
                  if (contact) setPatientLabel(contact.label);
                }}
              />
            </div>
            {showPatient555Warning && (
              <div className="banner warn">{SAMPLE_555_WARNING}</div>
            )}
            <button
              className="btn primary"
              disabled={!clinician || clinician.status !== "Available"}
              onClick={startCall}
            >
              Start clinician call (rings clinician first)
            </button>
            {shownCall && (
              <div className="queue-item stack">
                <div className="row" style={{ justifyContent: "space-between" }}>
                  <strong>{visibleText(shownCall.caller_label ?? "", { record: shownCall, mode: "caller" })}</strong>
                  <span className="pill">{shownCall.state}</span>
                </div>
                <div className="subtle">{visibleText(shownCall.reason ?? "", { record: shownCall })}</div>
                <div className="timeline">
                  {FLOW.map((step) => (
                    <div key={step} className={`step ${shownCall.state === step ? "on" : ""}`}>
                      {step}
                    </div>
                  ))}
                </div>
                <div className="subtle" style={{ fontSize: 13 }}>
                  Legs:{" "}
                  {(snapshot.legs ?? [])
                    .filter((leg) => leg.work_item_id === shownCall.id)
                    .map((leg) => `${leg.leg_role}:${leg.state}`)
                    .join(" · ")}
                </div>
                {activeCall && (
                  <>
                    {["bridged", "held"].includes(activeCall.state) && (
                      <div className="row">
                        <button
                          className="btn"
                          onClick={() =>
                            run(() =>
                              api(`/api/calls/${activeCall.id}`, {
                                method: "POST",
                                body: JSON.stringify({ action: activeCall.state === "held" ? "unhold" : "hold" }),
                              }),
                            )
                          }
                        >
                          {activeCall.state === "held" ? "Unhold" : "Hold"}
                        </button>
                        <button
                          className="btn"
                          onClick={() =>
                            run(() =>
                              api(`/api/calls/${activeCall.id}`, {
                                method: "POST",
                                body: JSON.stringify({ action: activeCall.muted ? "unmute" : "mute" }),
                              }),
                            )
                          }
                        >
                          {activeCall.muted ? "Unmute" : "Mute"}
                        </button>
                      </div>
                    )}
                    <button
                      className="btn danger"
                      onClick={() =>
                        run(() =>
                          api(`/api/calls/${activeCall.id}`, {
                            method: "POST",
                            body: JSON.stringify({ action: "hangup" }),
                          }),
                        )
                      }
                    >
                      Hang up
                    </button>
                  </>
                )}
                {wrapCall && (
                  <div className="banner ok stack">
                    <strong>Call ended.</strong>
                    <p className="subtle">
                      Finish and free this clinician so they can take another call.
                    </p>
                    <button
                      className="btn primary"
                      style={{ fontSize: 16, padding: "12px 16px" }}
                      onClick={() =>
                        run(() =>
                          api(`/api/calls/${wrapCall.id}`, {
                            method: "POST",
                            body: JSON.stringify({
                              action: "dispose",
                              disposition: "Clinician call complete",
                              notes: "",
                            }),
                          }),
                        )
                      }
                    >
                      Finish and free this clinician
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        </section>

        <section className="stack">
          <div className="card stack">
            <h2>Clinician texting</h2>
            <p className="subtle">
              U.S. SMS only. Threads stay in the app. In live mode the server sends through the Telnyx Messaging API only when the API key and a from number or messaging profile are configured; otherwise it stays in demo behavior.
            </p>
            <div className="field">
              <label htmlFor="ClinicianConsole6">Message</label>
              <textarea id="ClinicianConsole6"
                rows={3}
                value={messageBody}
                onChange={(event) => setMessageBody(event.target.value)}
              />
            </div>
            <button className="btn primary" onClick={sendMessage}>
              Send clinician text
            </button>
            <div className="stack">
              <div className="row" style={{ justifyContent: "space-between" }}>
                <strong>Threads</strong>
                <button className="btn" onClick={() => loadThreads().catch(() => {})}>Refresh</button>
              </div>
              {threads.length === 0 && <p className="subtle">No clinician threads yet. Send a message to start one.</p>}
              {threads.map((thread) => (
                <button
                  key={thread.id}
                  className="btn"
                  style={{ textAlign: "left" }}
                  onClick={() => setActiveThreadId(thread.id)}
                >
                  <div>{thread.title}</div>
                  <div className="subtle" style={{ fontSize: 12 }}>
                    {thread.message_count} messages · last: {thread.last_status}
                    {activeThreadId === thread.id ? " · selected" : ""}
                  </div>
                </button>
              ))}
            </div>
            {activeThread && (
              <div className="stack">
                <div className="row" style={{ justifyContent: "space-between" }}>
                  <strong>{activeThread.title}</strong>
                  <span className="pill">thread</span>
                </div>
                {(activeThread.messages ?? []).length === 0 && <p className="subtle">No messages in this thread yet.</p>}
                {(activeThread.messages ?? []).map((message) => (
                  <div key={message.id} className="queue-item stack">
                    <div className="row" style={{ justifyContent: "space-between" }}>
                      <strong>{message.direction === "outbound" ? "Clinician" : "Reply"}</strong>
                      <span className={statusPill(message.status)}>{message.status}</span>
                    </div>
                    <div>{message.body}</div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>
      </div>

      <section className="card stack">
        <h2>Clinician HTTP contract for Contact Center mobile apps</h2>
        <p className="subtle">
          These HTTPS routes are the same contract this web console uses. The mobile app is a control screen too; it does not open an audio session or add a calling SDK.
        </p>
        {CLINICIAN_ROUTES.map((route) => (
          <div key={route.path + route.body} className="queue-item stack">
            <code>{route.method} {route.path}</code>
            <div className="subtle">{route.purpose}</div>
            <code style={{ fontSize: 12 }}>{route.body}</code>
          </div>
        ))}
      </section>
    </div>
  );
}
