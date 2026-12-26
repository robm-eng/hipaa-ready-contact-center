"use client";

import { useEffect, useState } from "react";

async function api(path, options) {
  const response = await fetch(path, {
    ...options,
    headers: { "Content-Type": "application/json", ...(options?.headers || {}) },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || "Request failed");
  return data;
}

const STOP_RE = /^(STOP|STOPALL|UNSUBSCRIBE|CANCEL|END|QUIT|REVOKE|OPTOUT)[.!?]*$/i;
const CONFIRM_RE = /^C[.!]*$/i;

function statusPill(status) {
  if (status === "failed") return "pill busy";
  if (status === "delivered" || status === "received") return "pill live";
  if (status === "queued") return "pill away";
  return "pill";
}

export default function PatientMessages({ refresh }) {
  const [patients, setPatients] = useState([]);
  const [templates, setTemplates] = useState({});
  const [threads, setThreads] = useState([]);
  const [patientId, setPatientId] = useState("");
  const [activeThread, setActiveThread] = useState(null);
  const [notice, setNotice] = useState("");
  const [warning, setWarning] = useState("");

  const selectedId = patientId || patients[0]?.id || "";
  const patient = patients.find((item) => item.id === selectedId) ?? null;

  async function loadAll() {
    const data = await api("/api/patient-messages");
    setPatients(data.patients ?? []);
    setTemplates(data.templates ?? {});
    setThreads(data.threads ?? []);
    if (!patientId && data.patients?.[0]) setPatientId(data.patients[0].id);
  }

  async function loadThread(id = selectedId) {
    if (!id) {
      setActiveThread(null);
      return;
    }
    const data = await api("/api/patient-messages", {
      method: "POST",
      body: JSON.stringify({ action: "list-thread", patientId: id }),
    });
    setActiveThread(
      data.thread ? { ...data.thread, messages: data.messages ?? [] } : null,
    );
  }

  useEffect(() => {
    loadAll().catch((error) => setWarning(error.message));
  }, []);

  useEffect(() => {
    if (!selectedId) {
      setActiveThread(null);
      return;
    }
    loadThread(selectedId).catch(() => {});
  }, [selectedId]);

  useEffect(() => {
    const timer = setInterval(async () => {
      try {
        const data = await api("/api/patient-messages");
        setPatients(data.patients ?? []);
        setTemplates(data.templates ?? {});
        setThreads(data.threads ?? []);
        if (selectedId) {
          const threadData = await api("/api/patient-messages", {
            method: "POST",
            body: JSON.stringify({ action: "list-thread", patientId: selectedId }),
          });
          setActiveThread(
            threadData.thread
              ? { ...threadData.thread, messages: threadData.messages ?? [] }
              : null,
          );
        }
      } catch {
        // Keep the last good view if a poll fails.
      }
    }, 2000);
    return () => clearInterval(timer);
  }, [selectedId]);

  async function sendTemplate(key) {
    setNotice("");
    setWarning("");
    try {
      const result = await api("/api/patient-messages", {
        method: "POST",
        body: JSON.stringify({ action: "send", patientId: selectedId, template: key }),
      });
      if (result.patients) setPatients(result.patients);
      if (result.warning) setWarning(result.warning);
      if (!result.ok) {
        setWarning(result.error || "Send refused.");
      } else {
        setNotice(
          result.simulated
            ? `Demo: sent the ${key} template. A fictional patient reply will appear in the thread.`
            : `Sent the ${key} template through the Telnyx Messaging API.`,
        );
      }
      await loadThread(selectedId);
      if (result.threads) setThreads(result.threads);
      if (result.ok) {
        setTimeout(() => loadThread(selectedId).catch(() => {}), 500);
        setTimeout(() => loadThread(selectedId).catch(() => {}), 1200);
      }
      if (refresh) await refresh();
    } catch (error) {
      setWarning(error.message);
    }
  }

  async function simulateReply(text) {
    setNotice("");
    setWarning("");
    try {
      const result = await api("/api/patient-messages", {
        method: "POST",
        body: JSON.stringify({ action: "simulate-reply", patientId: selectedId, text }),
      });
      if (result.patients) setPatients(result.patients);
      if (result.optedOut) {
        setNotice("STOP recorded. This number is opted out, and later sends will be refused.");
      } else if (result.confirmed) {
        setNotice("Patient replied C — the visit is marked confirmed on the thread.");
      } else {
        setNotice(`Patient reply recorded: ${text}`);
      }
      await loadThread(selectedId);
    } catch (error) {
      setWarning(error.message);
    }
  }

  async function toggleConsent() {
    if (!patient) return;
    setNotice("");
    setWarning("");
    try {
      const result = await api("/api/patient-messages", {
        method: "POST",
        body: JSON.stringify({
          action: "set-consent",
          patientId: patient.id,
          consent: !patient.sms_consent,
        }),
      });
      setPatients(result.patients ?? patients);
      setNotice(
        result.patient.sms_consent
          ? "Demo consent is now recorded on this fictional patient record."
          : "Demo consent is now missing on this fictional patient record.",
      );
    } catch (error) {
      setWarning(error.message);
    }
  }

  return (
    <div className="stack">
      <div className="banner ok">
        Patient texts use two minimum-necessary templates only — no diagnosis, medication, visit type, clinician name, address, or balance. U.S. SMS only; no chat apps and no email.
      </div>
      {warning && <div className="banner warn">{warning}</div>}
      {notice && <div className="banner ok">{notice}</div>}

      <div className="grid-desktop">
        <section className="card stack">
          <h2>Patient record</h2>
          <p className="subtle">
            Fictional patients on reserved 555 numbers. Consent and STOP opt-out are stored on the patient record.
          </p>
          <div className="field">
            <label htmlFor="PatientMessages1">Patient</label>
            <select id="PatientMessages1"
              value={selectedId}
              onChange={(event) => {
                setPatientId(event.target.value);
                setNotice("");
                setWarning("");
              }}
            >
              {patients.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.label} · {item.phone_number}
                </option>
              ))}
            </select>
          </div>
          {patient && (
            <>
              <div className="row">
                <span className={patient.sms_consent ? "pill live" : "pill busy"}>
                  {patient.sms_consent ? "SMS consent on record" : "SMS consent missing"}
                </span>
                <span className={patient.opted_out ? "pill busy" : "pill live"}>
                  {patient.opted_out ? "Opted out (STOP)" : "Not opted out"}
                </span>
                <span className="pill">U.S. SMS · 555 demo</span>
              </div>
              {!patient.sms_consent && (
                <div className="banner warn">
                  Sends for {patient.label} are refused until consent is recorded on this fictional record.
                </div>
              )}
              {patient.opted_out && (
                <div className="banner warn">
                  This number replied STOP and is opted out. Later sends fail with a clear reason.
                </div>
              )}
              <button className="btn" onClick={toggleConsent}>
                {patient.sms_consent ? "Demo: remove consent" : "Demo: record consent"}
              </button>
            </>
          )}
          <p className="subtle" style={{ fontSize: 13 }}>
            {threads.length} patient thread{threads.length === 1 ? "" : "s"} stored in the app. There is no chat app or email channel.
          </p>
        </section>

        <section className="card stack">
          <h2>Minimum-necessary templates</h2>
          <p className="subtle">
            Only these two templates can be sent. The server ignores any custom body.
          </p>
          {Object.entries(templates).map(([key, text]) => (
            <div key={key} className="queue-item stack">
              <div className="row" style={{ justifyContent: "space-between" }}>
                <strong>{key === "scheduling" ? "Scheduling" : "Billing"}</strong>
                <span className="pill">Template only</span>
              </div>
              <div>{text}</div>
              <button className="btn primary" onClick={() => sendTemplate(key)}>
                Send {key} text
              </button>
            </div>
          ))}
        </section>
      </div>

      <section className="card stack">
        <div className="row" style={{ justifyContent: "space-between" }}>
          <h2>Patient thread</h2>
          {patient && (
            <div className="row">
              <button className="btn" onClick={() => simulateReply("C")}>
                Demo: patient replies C
              </button>
              <button className="btn" onClick={() => simulateReply("STOP")}>
                Demo: patient replies STOP
              </button>
            </div>
          )}
        </div>
        {!activeThread && (
          <p className="subtle">No messages yet for this patient. Send a template to start the thread.</p>
        )}
        {activeThread && (
          <>
            <div className="subtle">{activeThread.title}</div>
            {(activeThread.messages ?? []).map((message) => {
              const body = String(message.body ?? "");
              const stop = STOP_RE.test(body.trim());
              const confirm = CONFIRM_RE.test(body.trim());
              return (
                <div key={message.id} className="queue-item stack">
                  <div className="row" style={{ justifyContent: "space-between" }}>
                    <strong>{message.direction === "outbound" ? "Clinic" : "Patient"}</strong>
                    <div className="row">
                      {confirm && message.direction === "inbound" && (
                        <span className="pill live">Confirmed</span>
                      )}
                      {stop && message.direction === "inbound" && (
                        <span className="pill busy">Opt-out</span>
                      )}
                      <span className={statusPill(message.status)}>{message.status}</span>
                    </div>
                  </div>
                  <div>{body}</div>
                </div>
              );
            })}
          </>
        )}
      </section>
    </div>
  );
}
