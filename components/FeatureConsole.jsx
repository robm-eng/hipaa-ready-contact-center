"use client";

import { useCallback, useEffect, useState } from "react";
import { mergeSnapshotWithFinished } from "../lib/ui-state.mjs";
import { visibleText } from "./workspace/model.mjs";
import "./feature-console.css";

const TABS = [
  ["recording", "Recording"],
  ["ai", "AI assistants"],
  ["messaging", "Unified messaging"],
  ["channels", "Chat & email"],
  ["customers", "Customer profile"],
  ["onboarding", "Onboarding"],
  ["branding", "Branding"],
];

async function api(path, { method = "GET", body } = {}) {
  const response = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const type = response.headers.get("content-type") || "";
  const data = type.includes("json") ? await response.json().catch(() => ({})) : await response.text();
  if (!response.ok) {
    const error = new Error(
      (typeof data === "object" && (data.error || data.message)) || `Request failed (${response.status})`,
    );
    error.status = response.status;
    error.code = typeof data === "object" ? data.code : undefined;
    throw error;
  }
  return data;
}

function Disabled({ title, error }) {
  return (
    <div className="fc-notice fc-notice-warn" role="status">
      <strong>{title} is turned off on this server.</strong>
      <p>
        Every optional feature is off by default. Set its server-side{" "}
        <code>CC_FEATURE_*</code> flag to enable it. No data was changed.
      </p>
      {error ? <p className="fc-muted">Server response: {error}</p> : null}
    </div>
  );
}

function Notice({ tone = "info", children }) {
  if (!children) return null;
  return (
    <div className={`fc-notice fc-notice-${tone}`} role={tone === "danger" ? "alert" : "status"}>
      {children}
    </div>
  );
}

function Loading({ label = "Loading…" }) {
  return (
    <p className="fc-muted" role="status">
      {label}
    </p>
  );
}

function ErrorOrDisabled({ error, title, onRetry }) {
  if (!error) return null;
  if (error.code === "FEATURE_DISABLED") return <Disabled title={title} error={error.message} />;
  return (
    <Notice tone="danger">
      {error.message}{" "}
      {onRetry ? (
        <button type="button" className="fc-link" onClick={onRetry}>
          Retry
        </button>
      ) : null}
    </Notice>
  );
}

// ---------------------------------------------------------------------------
// Recording
// ---------------------------------------------------------------------------
function RecordingPanel({ calls }) {
  const [recordings, setRecordings] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [message, setMessage] = useState("");
  const [callId, setCallId] = useState(calls[0]?.id || "");
  const [consent, setConsent] = useState(false);
  const [retentionDays, setRetentionDays] = useState("30");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await api("/api/recordings");
      setRecordings(data.recordings || []);
      setError(null);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  async function act(body, okMessage) {
    setMessage("");
    try {
      await api("/api/recordings", { method: "POST", body });
      setMessage(okMessage);
      await load();
    } catch (err) {
      setMessage(err.message);
    }
  }

  return (
    <section aria-labelledby="fc-recording-heading">
      <h2 id="fc-recording-heading">Recording</h2>
      <p className="fc-muted">
        Consent-gated recordings are encrypted at rest, played only through an authenticated URL, and
        removed by retention or explicit deletion. Recording stays off unless a server owner enables it.
      </p>
      <ErrorOrDisabled error={error} title="Recording" onRetry={load} />
      {!error || error.code !== "FEATURE_DISABLED" ? (
        <>
          <div className="fc-card">
            <h3>Start a recording</h3>
            <div className="fc-grid">
              <label className="fc-field">
                <span>Call</span>
                <select value={callId} onChange={(event) => setCallId(event.target.value)}>
                  <option value="">Choose a call…</option>
                  {calls.map((call) => (
                    <option key={call.id} value={call.id}>
                      {visibleText(call.caller_label || call.caller_number || call.id, { record: call, mode: "caller" })} · {call.state}
                    </option>
                  ))}
                </select>
              </label>
              <label className="fc-field">
                <span>Retention (days)</span>
                <input
                  type="number"
                  min="1"
                  max="365"
                  value={retentionDays}
                  onChange={(event) => setRetentionDays(event.target.value)}
                />
              </label>
            </div>
            <label className="fc-check">
              <input
                type="checkbox"
                checked={consent}
                onChange={(event) => setConsent(event.target.checked)}
              />
              <span>Consent announcement played before recording starts</span>
            </label>
            <button
              type="button"
              className="fc-btn fc-btn-primary"
              disabled={!callId || !consent}
              onClick={() =>
                act(
                  {
                    action: "start",
                    callId,
                    consentAnnounced: consent,
                    retentionDays: Number(retentionDays) || undefined,
                  },
                  "Recording started.",
                )
              }
            >
              Start recording
            </button>
            {!consent ? (
              <p className="fc-hint">The server refuses to start until consent is confirmed.</p>
            ) : null}
          </div>
          <Notice tone={message.includes("refused") || message.includes("must") || message.includes("not") ? "danger" : "info"}>
            {message}
          </Notice>
          <div className="fc-card">
            <div className="fc-row-head">
              <h3>Recordings</h3>
              <button type="button" className="fc-btn" onClick={load}>
                Refresh
              </button>
            </div>
            {loading ? <Loading /> : null}
            {!loading && recordings.length === 0 ? <p className="fc-muted">No recordings yet.</p> : null}
            {recordings.length > 0 ? (
              <div className="fc-table-wrap">
                <table className="fc-table">
                  <thead>
                    <tr>
                      <th>Call</th>
                      <th>Status</th>
                      <th>Encrypted</th>
                      <th>Duration</th>
                      <th>Retention</th>
                      <th>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {recordings.map((recording) => (
                      <tr key={recording.id}>
                        <td>{recording.call_id}</td>
                        <td>{recording.status}</td>
                        <td>{recording.encrypted ? "Yes" : "No"}</td>
                        <td>{recording.duration_seconds == null ? "—" : `${recording.duration_seconds}s`}</td>
                        <td>{recording.retention_days} days</td>
                        <td className="fc-actions">
                          {recording.status === "recording" ? (
                            <button type="button" className="fc-btn fc-btn-sm" onClick={() => act({ action: "pause", id: recording.id }, "Recording paused.")}>
                              Pause
                            </button>
                          ) : null}
                          {recording.status === "paused" ? (
                            <button type="button" className="fc-btn fc-btn-sm" onClick={() => act({ action: "resume", id: recording.id }, "Recording resumed.")}>
                              Resume
                            </button>
                          ) : null}
                          {["recording", "paused"].includes(recording.status) ? (
                            <button type="button" className="fc-btn fc-btn-sm" onClick={() => act({ action: "stop", id: recording.id }, "Recording stopped and encrypted.")}>
                              Stop
                            </button>
                          ) : null}
                          {recording.status === "completed" ? (
                            <a className="fc-link" href={`/api/recordings/${recording.id}/playback`} target="_blank" rel="noreferrer">
                              Open playback
                            </a>
                          ) : null}
                          {recording.status !== "deleted" ? (
                            <button type="button" className="fc-btn fc-btn-sm fc-btn-danger" onClick={() => act({ action: "delete", id: recording.id, reason: "requested" }, "Recording deleted.")}>
                              Delete
                            </button>
                          ) : null}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
          </div>
        </>
      ) : null}
    </section>
  );
}

// ---------------------------------------------------------------------------
// AI assistants
// ---------------------------------------------------------------------------
function AiPanel({ calls, queues }) {
  const [assistants, setAssistants] = useState([]);
  const [sessions, setSessions] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [message, setMessage] = useState("");
  const [form, setForm] = useState({ name: "", greeting: "", instructions: "", tags: "" });
  const [sessionForm, setSessionForm] = useState({
    assistantId: "",
    callId: "",
    context: "{}",
    sessionId: "",
    queueId: queues[0]?.id || "q_intake",
    summary: "",
    agentId: "agt_maya",
  });

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await api("/api/ai/assistants");
      setAssistants(data.assistants || []);
      setSessions(data.sessions || []);
      setError(null);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  async function post(body, okMessage) {
    setMessage("");
    try {
      await api("/api/ai/assistants", { method: "POST", body });
      setMessage(okMessage);
      await load();
    } catch (err) {
      setMessage(err.message);
    }
  }

  return (
    <section aria-labelledby="fc-ai-heading">
      <h2 id="fc-ai-heading">AI assistants and human handoff</h2>
      <p className="fc-muted">
        Telnyx-hosted assistants only. Data retention defaults off, and prompts, names, tags and handoff
        context reject obvious PHI patterns. Handoff carries context to the selected queue.
      </p>
      <ErrorOrDisabled error={error} title="AI assistants" onRetry={load} />
      {!error || error.code !== "FEATURE_DISABLED" ? (
        <>
          <div className="fc-card">
            <h3>Create assistant</h3>
            <div className="fc-grid">
              <label className="fc-field">
                <span>Name</span>
                <input value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} maxLength={80} />
              </label>
              <label className="fc-field">
                <span>Tags (comma separated)</span>
                <input value={form.tags} onChange={(event) => setForm({ ...form, tags: event.target.value })} />
              </label>
              <label className="fc-field fc-field-wide">
                <span>Greeting</span>
                <input value={form.greeting} onChange={(event) => setForm({ ...form, greeting: event.target.value })} maxLength={600} />
              </label>
              <label className="fc-field fc-field-wide">
                <span>Instructions</span>
                <textarea
                  rows={3}
                  value={form.instructions}
                  onChange={(event) => setForm({ ...form, instructions: event.target.value })}
                  maxLength={4000}
                />
              </label>
            </div>
            <p className="fc-hint">Engine: Telnyx-hosted (fixed). Data retention: off.</p>
            <button
              type="button"
              className="fc-btn fc-btn-primary"
              disabled={!form.name.trim()}
              onClick={() =>
                post(
                  {
                    action: "create",
                    name: form.name,
                    greeting: form.greeting || null,
                    instructions: form.instructions || null,
                    tags: form.tags.split(",").map((tag) => tag.trim()).filter(Boolean),
                  },
                  "Assistant created as a draft.",
                )
              }
            >
              Create assistant
            </button>
          </div>

          <div className="fc-card">
            <div className="fc-row-head">
              <h3>Assistants</h3>
              <button type="button" className="fc-btn" onClick={load}>
                Refresh
              </button>
            </div>
            {loading ? <Loading /> : null}
            {!loading && assistants.length === 0 ? <p className="fc-muted">No assistants yet.</p> : null}
            {assistants.length > 0 ? (
              <div className="fc-table-wrap">
                <table className="fc-table">
                  <thead>
                    <tr>
                      <th>Name</th>
                      <th>Engine</th>
                      <th>Status</th>
                      <th>Retention</th>
                      <th>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {assistants.map((assistant) => (
                      <tr key={assistant.id}>
                        <td>{assistant.name}</td>
                        <td>{assistant.engine}</td>
                        <td>{assistant.status}</td>
                        <td>{assistant.data_retention ? "on" : "off"}</td>
                        <td className="fc-actions">
                          {assistant.status !== "active" ? (
                            <button
                              type="button"
                              className="fc-btn fc-btn-sm"
                              onClick={() => post({ action: "update", id: assistant.id, status: "active" }, "Assistant activated.")}
                            >
                              Activate
                            </button>
                          ) : null}
                          {assistant.status !== "archived" ? (
                            <button
                              type="button"
                              className="fc-btn fc-btn-sm"
                              onClick={() => post({ action: "update", id: assistant.id, status: "archived" }, "Assistant archived.")}
                            >
                              Archive
                            </button>
                          ) : null}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
          </div>

          <div className="fc-card">
            <h3>Sessions and handoff</h3>
            <div className="fc-grid">
              <label className="fc-field">
                <span>Active assistant</span>
                <select
                  value={sessionForm.assistantId}
                  onChange={(event) => setSessionForm({ ...sessionForm, assistantId: event.target.value })}
                >
                  <option value="">Choose…</option>
                  {assistants
                    .filter((assistant) => assistant.status === "active")
                    .map((assistant) => (
                      <option key={assistant.id} value={assistant.id}>
                        {assistant.name}
                      </option>
                    ))}
                </select>
              </label>
              <label className="fc-field">
                <span>Call</span>
                <select
                  value={sessionForm.callId}
                  onChange={(event) => setSessionForm({ ...sessionForm, callId: event.target.value })}
                >
                  <option value="">No call</option>
                  {calls.map((call) => (
                    <option key={call.id} value={call.id}>
                      {visibleText(call.caller_label || call.id, { record: call, mode: "caller" })} · {call.state}
                    </option>
                  ))}
                </select>
              </label>
              <label className="fc-field fc-field-wide">
                <span>Context JSON</span>
                <textarea
                  rows={2}
                  value={sessionForm.context}
                  onChange={(event) => setSessionForm({ ...sessionForm, context: event.target.value })}
                />
              </label>
            </div>
            <button
              type="button"
              className="fc-btn"
              disabled={!sessionForm.assistantId}
              onClick={() => {
                let context = {};
                try {
                  context = JSON.parse(sessionForm.context || "{}");
                } catch {
                  setMessage("Context must be valid JSON.");
                  return;
                }
                post(
                  { action: "start-session", assistantId: sessionForm.assistantId, callId: sessionForm.callId || null, context },
                  "AI session started.",
                );
              }}
            >
              Start session
            </button>

            <div className="fc-grid fc-gap-top">
              <label className="fc-field">
                <span>Session</span>
                <select
                  value={sessionForm.sessionId}
                  onChange={(event) => setSessionForm({ ...sessionForm, sessionId: event.target.value })}
                >
                  <option value="">Choose…</option>
                  {sessions.map((session) => (
                    <option key={session.id} value={session.id}>
                      {session.id} · {session.status}
                    </option>
                  ))}
                </select>
              </label>
              <label className="fc-field">
                <span>Handoff queue</span>
                <select
                  value={sessionForm.queueId}
                  onChange={(event) => setSessionForm({ ...sessionForm, queueId: event.target.value })}
                >
                  {queues.map((queue) => (
                    <option key={queue.id} value={queue.id}>
                      {queue.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="fc-field">
                <span>Handoff agent id</span>
                <input
                  value={sessionForm.agentId}
                  onChange={(event) => setSessionForm({ ...sessionForm, agentId: event.target.value })}
                />
              </label>
              <label className="fc-field fc-field-wide">
                <span>Handoff summary</span>
                <input
                  value={sessionForm.summary}
                  onChange={(event) => setSessionForm({ ...sessionForm, summary: event.target.value })}
                  maxLength={800}
                />
              </label>
            </div>
            <div className="fc-actions">
              <button
                type="button"
                className="fc-btn"
                disabled={!sessionForm.sessionId}
                onClick={() => post({ action: "update-context", sessionId: sessionForm.sessionId, context: { note: "updated from feature console" } }, "Context updated.")}
              >
                Update context
              </button>
              <button
                type="button"
                className="fc-btn"
                disabled={!sessionForm.sessionId}
                onClick={() => post({ action: "request-handoff", sessionId: sessionForm.sessionId, queueId: sessionForm.queueId, summary: sessionForm.summary }, "Handoff requested.")}
              >
                Request handoff
              </button>
              <button
                type="button"
                className="fc-btn"
                disabled={!sessionForm.sessionId}
                onClick={() => post({ action: "complete-handoff", sessionId: sessionForm.sessionId, agentId: sessionForm.agentId }, "Handoff completed.")}
              >
                Complete handoff
              </button>
              <button
                type="button"
                className="fc-btn"
                disabled={!sessionForm.sessionId}
                onClick={() => post({ action: "end-session", sessionId: sessionForm.sessionId }, "Session ended.")}
              >
                End session
              </button>
            </div>
          </div>
          <Notice tone={message.includes("not") || message.includes("must") || message.includes("PHI") ? "danger" : "info"}>{message}</Notice>
          {sessions.length > 0 ? (
            <div className="fc-card">
              <h3>Recent sessions</h3>
              <div className="fc-table-wrap">
                <table className="fc-table">
                  <thead>
                    <tr>
                      <th>ID</th>
                      <th>Status</th>
                      <th>Queue</th>
                      <th>Summary</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sessions.slice(0, 10).map((session) => (
                      <tr key={session.id}>
                        <td>{session.id}</td>
                        <td>{session.status}</td>
                        <td>{session.handoff_queue_id || "—"}</td>
                        <td>{session.handoff_summary || "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          ) : null}
        </>
      ) : null}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Unified messaging
// ---------------------------------------------------------------------------
function MessagingPanel() {
  const [threads, setThreads] = useState([]);
  const [summary, setSummary] = useState(null);
  const [selected, setSelected] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [message, setMessage] = useState("");
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [reply, setReply] = useState("");
  const [template, setTemplate] = useState("scheduling");
  const [assignee, setAssignee] = useState("");
  const [priority, setPriority] = useState("0");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await api(`/api/messaging/threads${unreadOnly ? "?unread=1" : ""}`);
      setThreads(data.threads || []);
      setSummary(data.summary || null);
      setError(null);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, [unreadOnly]);
  useEffect(() => {
    load();
  }, [load]);

  async function openThread(threadId) {
    try {
      const data = await api(`/api/messaging/threads?threadId=${encodeURIComponent(threadId)}`);
      setSelected(data.thread);
    } catch (err) {
      setMessage(err.message);
    }
  }

  async function post(body, okMessage) {
    setMessage("");
    try {
      await api("/api/messaging/threads", { method: "POST", body });
      setMessage(okMessage);
      await load();
      if (selected?.id) await openThread(selected.id);
    } catch (err) {
      setMessage(err.message);
    }
  }

  return (
    <section aria-labelledby="fc-messaging-heading">
      <h2 id="fc-messaging-heading">Unified messaging</h2>
      <p className="fc-muted">
        Clinician and patient SMS threads share the existing senders. Patient threads only accept the
        generic scheduling or billing templates; free-form patient text is refused.
      </p>
      <ErrorOrDisabled error={error} title="Unified messaging" onRetry={load} />
      {!error || error.code !== "FEATURE_DISABLED" ? (
        <>
          <div className="fc-card">
            <div className="fc-row-head">
              <h3>Threads</h3>
              <div className="fc-actions">
                <label className="fc-check">
                  <input type="checkbox" checked={unreadOnly} onChange={(event) => setUnreadOnly(event.target.checked)} />
                  <span>Unread only</span>
                </label>
                <button type="button" className="fc-btn" onClick={load}>
                  Refresh
                </button>
              </div>
            </div>
            {summary ? (
              <p className="fc-muted">
                {summary.total} threads · {summary.unread_threads} unread threads ({summary.unread_messages} messages) ·{" "}
                {summary.unassigned} unassigned
              </p>
            ) : null}
            {loading ? <Loading /> : null}
            {!loading && threads.length === 0 ? <p className="fc-muted">No message threads yet.</p> : null}
            {threads.length > 0 ? (
              <div className="fc-table-wrap">
                <table className="fc-table">
                  <thead>
                    <tr>
                      <th>Thread</th>
                      <th>Kind</th>
                      <th>Unread</th>
                      <th>Priority</th>
                      <th>Last message</th>
                      <th>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {threads.map((thread) => (
                      <tr key={thread.id}>
                        <td>{thread.title || thread.contact_number || thread.id}</td>
                        <td>{thread.kind}</td>
                        <td>{thread.unread_count}</td>
                        <td>{thread.priority}</td>
                        <td>{thread.last_body || "—"}</td>
                        <td>
                          <button type="button" className="fc-btn fc-btn-sm" onClick={() => openThread(thread.id)}>
                            Open
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
          </div>

          {selected ? (
            <div className="fc-card">
              <div className="fc-row-head">
                <h3>{selected.title || selected.id}</h3>
                <span className="fc-muted">{selected.kind} · unread {selected.unread_count}</span>
              </div>
              <div className="fc-thread">
                {(selected.messages || []).map((item) => (
                  <div key={item.id} className={`fc-bubble fc-bubble-${item.direction}`}>
                    <span className="fc-muted">
                      {item.direction} · {item.status}
                    </span>
                    <p>{item.body}</p>
                  </div>
                ))}
              </div>
              <div className="fc-grid">
                <label className="fc-field">
                  <span>Assign to user id</span>
                  <input value={assignee} onChange={(event) => setAssignee(event.target.value)} placeholder="user id" />
                </label>
                <label className="fc-field">
                  <span>Priority</span>
                  <select value={priority} onChange={(event) => setPriority(event.target.value)}>
                    <option value="0">Normal (0)</option>
                    <option value="1">1</option>
                    <option value="2">High (2)</option>
                    <option value="3">Urgent (3)</option>
                  </select>
                </label>
              </div>
              <div className="fc-actions">
                <button type="button" className="fc-btn" onClick={() => post({ action: "mark-read", threadId: selected.id }, "Thread marked read.")}>
                  Mark read
                </button>
                <button type="button" className="fc-btn" onClick={() => post({ action: "assign", threadId: selected.id, assignedTo: assignee || null }, "Thread assigned.")}>
                  Assign
                </button>
                <button type="button" className="fc-btn" onClick={() => post({ action: "priority", threadId: selected.id, priority: Number(priority) }, "Priority updated.")}>
                  Save priority
                </button>
              </div>
              {selected.kind === "patient" ? (
                <div className="fc-grid fc-gap-top">
                  <label className="fc-field">
                    <span>Patient template</span>
                    <select value={template} onChange={(event) => setTemplate(event.target.value)}>
                      <option value="scheduling">Scheduling reminder</option>
                      <option value="billing">Billing reminder</option>
                    </select>
                  </label>
                  <div className="fc-field fc-field-action">
                    <span>Send template</span>
                    <button
                      type="button"
                      className="fc-btn fc-btn-primary"
                      onClick={() => post({ action: "reply", threadId: selected.id, template }, "Patient template sent.")}
                    >
                      Send template
                    </button>
                  </div>
                </div>
              ) : (
                <div className="fc-gap-top">
                  <label className="fc-field">
                    <span>Reply to clinician thread</span>
                    <textarea rows={2} value={reply} onChange={(event) => setReply(event.target.value)} />
                  </label>
                  <button
                    type="button"
                    className="fc-btn fc-btn-primary"
                    disabled={!reply.trim()}
                    onClick={() => {
                      post({ action: "reply", threadId: selected.id, body: reply }, "Reply queued.");
                      setReply("");
                    }}
                  >
                    Send reply
                  </button>
                </div>
              )}
            </div>
          ) : null}
          <Notice tone={message.includes("only") || message.includes("required") || message.includes("not") ? "danger" : "info"}>
            {message}
          </Notice>
        </>
      ) : null}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Chat and email channels
// ---------------------------------------------------------------------------
function ChannelsPanel() {
  const [threads, setThreads] = useState([]);
  const [selected, setSelected] = useState(null);
  const [warning, setWarning] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [message, setMessage] = useState("");
  const [form, setForm] = useState({ channel: "web_chat", subject: "", contactLabel: "", contactAddress: "" });
  const [reply, setReply] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await api("/api/channels");
      setThreads(data.threads || []);
      setWarning(data.warning || "");
      setError(null);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  async function openThread(threadId) {
    try {
      const data = await api(`/api/channels?threadId=${encodeURIComponent(threadId)}`);
      setSelected(data.thread);
      setWarning(data.warning || warning);
    } catch (err) {
      setMessage(err.message);
    }
  }

  async function post(body, okMessage) {
    setMessage("");
    try {
      await api("/api/channels", { method: "POST", body });
      setMessage(okMessage);
      await load();
      if (selected?.id) await openThread(selected.id);
    } catch (err) {
      setMessage(err.message);
    }
  }

  return (
    <section aria-labelledby="fc-channels-heading">
      <h2 id="fc-channels-heading">Web chat and email channels</h2>
      <Notice tone="warn">{warning || "Web chat and email are built with PHI use disabled."}</Notice>
      <ErrorOrDisabled error={error} title="Chat and email channels" onRetry={load} />
      {!error || error.code !== "FEATURE_DISABLED" ? (
        <>
          <div className="fc-card">
            <h3>New thread</h3>
            <div className="fc-grid">
              <label className="fc-field">
                <span>Channel</span>
                <select value={form.channel} onChange={(event) => setForm({ ...form, channel: event.target.value })}>
                  <option value="web_chat">Web chat</option>
                  <option value="email">Email</option>
                </select>
              </label>
              <label className="fc-field">
                <span>Subject</span>
                <input value={form.subject} onChange={(event) => setForm({ ...form, subject: event.target.value })} />
              </label>
              <label className="fc-field">
                <span>Contact label</span>
                <input value={form.contactLabel} onChange={(event) => setForm({ ...form, contactLabel: event.target.value })} />
              </label>
              <label className="fc-field">
                <span>Contact address {form.channel === "email" ? "(email)" : "(optional)"}</span>
                <input value={form.contactAddress} onChange={(event) => setForm({ ...form, contactAddress: event.target.value })} />
              </label>
            </div>
            <button
              type="button"
              className="fc-btn fc-btn-primary"
              onClick={() =>
                post(
                  {
                    action: "create-thread",
                    channel: form.channel,
                    subject: form.subject || null,
                    contactLabel: form.contactLabel || null,
                    contactAddress: form.contactAddress || null,
                    phiEnabled: false,
                  },
                  "Channel thread created.",
                )
              }
            >
              Create thread
            </button>
          </div>

          <div className="fc-card">
            <div className="fc-row-head">
              <h3>Channel threads</h3>
              <button type="button" className="fc-btn" onClick={load}>
                Refresh
              </button>
            </div>
            {loading ? <Loading /> : null}
            {!loading && threads.length === 0 ? <p className="fc-muted">No channel threads yet.</p> : null}
            {threads.length > 0 ? (
              <div className="fc-table-wrap">
                <table className="fc-table">
                  <thead>
                    <tr>
                      <th>Channel</th>
                      <th>Subject</th>
                      <th>Contact</th>
                      <th>Status</th>
                      <th>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {threads.map((thread) => (
                      <tr key={thread.id}>
                        <td>{thread.channel}</td>
                        <td>{thread.subject || "—"}</td>
                        <td>{thread.contact_label || thread.contact_address || "—"}</td>
                        <td>{thread.status}</td>
                        <td>
                          <button type="button" className="fc-btn fc-btn-sm" onClick={() => openThread(thread.id)}>
                            Open
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
          </div>

          {selected ? (
            <div className="fc-card">
              <div className="fc-row-head">
                <h3>{selected.subject || selected.id}</h3>
                <span className="fc-muted">{selected.channel} · {selected.status}</span>
              </div>
              <div className="fc-thread">
                {(selected.messages || []).map((item) => (
                  <div key={item.id} className={`fc-bubble fc-bubble-${item.direction}`}>
                    <span className="fc-muted">
                      {item.direction} · {item.status}
                    </span>
                    <p>{item.body}</p>
                  </div>
                ))}
              </div>
              {selected.status === "open" ? (
                <>
                  <label className="fc-field">
                    <span>Reply (stored in app; outbound email is a draft and is not sent)</span>
                    <textarea rows={2} value={reply} onChange={(event) => setReply(event.target.value)} />
                  </label>
                  <div className="fc-actions">
                    <button
                      type="button"
                      className="fc-btn fc-btn-primary"
                      disabled={!reply.trim()}
                      onClick={() => {
                        post({ action: "reply", threadId: selected.id, body: reply }, "Reply recorded.");
                        setReply("");
                      }}
                    >
                      Save reply
                    </button>
                    <button
                      type="button"
                      className="fc-btn"
                      onClick={() => post({ action: "close-thread", threadId: selected.id }, "Thread closed.")}
                    >
                      Close thread
                    </button>
                  </div>
                </>
              ) : (
                <p className="fc-muted">This thread is closed.</p>
              )}
            </div>
          ) : null}
          <Notice tone={message.includes("PHI") || message.includes("disabled") || message.includes("must") || message.includes("closed") ? "danger" : "info"}>
            {message}
          </Notice>
        </>
      ) : null}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Customer profile
// ---------------------------------------------------------------------------
function CustomersPanel() {
  const [number, setNumber] = useState("");
  const [label, setLabel] = useState("");
  const [profile, setProfile] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(false);

  async function search() {
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams();
      if (number.trim()) params.set("number", number.trim());
      if (label.trim()) params.set("label", label.trim());
      const data = await api(`/api/customers?${params.toString()}`);
      setProfile(data);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }

  return (
    <section aria-labelledby="fc-customers-heading">
      <h2 id="fc-customers-heading">Customer profile</h2>
      <p className="fc-muted">
        Full interaction history for a caller: calls, callbacks, SMS threads, faxes and a merged
        timeline. Searches are recorded in the audit log.
      </p>
      <div className="fc-card">
        <div className="fc-grid">
          <label className="fc-field">
            <span>Phone number</span>
            <input value={number} onChange={(event) => setNumber(event.target.value)} placeholder="+14155550181" />
          </label>
          <label className="fc-field">
            <span>or Label</span>
            <input value={label} onChange={(event) => setLabel(event.target.value)} placeholder="Jordan" />
          </label>
        </div>
        <button type="button" className="fc-btn fc-btn-primary" disabled={(!number.trim() && !label.trim()) || loading} onClick={search}>
          {loading ? "Searching…" : "Search profile"}
        </button>
      </div>
      <ErrorOrDisabled error={error} title="Customer profile" onRetry={search} />
      {profile ? (
        <>
          <div className="fc-metrics">
            <div><span>Calls</span><strong>{profile.summary.calls}</strong></div>
            <div><span>Callbacks</span><strong>{profile.summary.callbacks}</strong></div>
            <div><span>Threads</span><strong>{profile.summary.threads}</strong></div>
            <div><span>Faxes</span><strong>{profile.summary.faxes}</strong></div>
            <div><span>Open callbacks</span><strong>{profile.summary.open_callbacks}</strong></div>
          </div>
          <div className="fc-card">
            <h3>Timeline</h3>
            {profile.timeline.length === 0 ? <p className="fc-muted">No matching interactions.</p> : null}
            <ol className="fc-timeline">
              {profile.timeline.map((item) => (
                <li key={`${item.type}-${item.id}`}>
                  <span className="fc-badge">{item.type.replace("_", " ")}</span>
                  <span>{item.summary}</span>
                  <span className="fc-muted">{item.at}</span>
                </li>
              ))}
            </ol>
          </div>
          {profile.calls.length > 0 ? (
            <div className="fc-card">
              <h3>Calls</h3>
              <div className="fc-table-wrap">
                <table className="fc-table">
                  <thead>
                    <tr>
                      <th>When</th>
                      <th>Direction</th>
                      <th>Queue</th>
                      <th>State</th>
                      <th>Disposition</th>
                      <th>Talk</th>
                    </tr>
                  </thead>
                  <tbody>
                    {profile.calls.map((call) => (
                      <tr key={call.id}>
                        <td>{call.created_at}</td>
                        <td>{call.direction}</td>
                        <td>{call.queue_name || "—"}</td>
                        <td>{call.state}</td>
                        <td>{call.disposition || "—"}</td>
                        <td>{call.talk_seconds == null ? "—" : `${call.talk_seconds}s`}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          ) : null}
        </>
      ) : null}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Onboarding
// ---------------------------------------------------------------------------
function OnboardingPanel() {
  const [state, setState] = useState(null);
  const [error, setError] = useState(null);
  const [message, setMessage] = useState("");
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await api("/api/onboarding");
      setState(data);
      setError(null);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  async function post(body, okMessage) {
    setMessage("");
    try {
      await api("/api/onboarding", { method: "POST", body });
      setMessage(okMessage);
      await load();
    } catch (err) {
      setMessage(err.message);
    }
  }

  return (
    <section aria-labelledby="fc-onboarding-heading">
      <h2 id="fc-onboarding-heading">Onboarding and deployment guide</h2>
      <p className="fc-muted">
        Configuration checks show pass, warn or fail without ever printing secret values. Progress is
        stored server-side.
      </p>
      <ErrorOrDisabled error={error} title="Onboarding" onRetry={load} />
      {loading ? <Loading /> : null}
      {state ? (
        <>
          <div className="fc-metrics">
            <div><span>Checks passed</span><strong>{state.summary.checksPassed}</strong></div>
            <div><span>Warnings</span><strong>{state.summary.checksWarned}</strong></div>
            <div><span>Failed</span><strong>{state.summary.checksFailed}</strong></div>
            <div><span>Steps done</span><strong>{state.summary.stepsCompleted}/{state.summary.stepsTotal}</strong></div>
            <div><span>Features on</span><strong>{state.summary.featuresEnabled}/{state.summary.featuresTotal}</strong></div>
          </div>
          <div className="fc-card">
            <h3>Configuration checks</h3>
            <ul className="fc-list">
              {state.checks.map((check) => (
                <li key={check.id}>
                  <span className={`fc-pill fc-pill-${check.status}`}>{check.status}</span>
                  <strong>{check.label}</strong>
                  <span className="fc-muted">{check.detail}</span>
                </li>
              ))}
            </ul>
          </div>
          <div className="fc-card">
            <h3>Setup checklist</h3>
            <ul className="fc-list">
              {state.steps.map((step) => (
                <li key={step.id}>
                  <span className={`fc-pill ${step.completed ? "fc-pill-pass" : "fc-pill-warn"}`}>
                    {step.completed ? "done" : "open"}
                  </span>
                  <div>
                    <strong>{step.title}</strong>
                    <p className="fc-muted">{step.detail}</p>
                  </div>
                  {step.completed ? (
                    <button type="button" className="fc-btn fc-btn-sm" onClick={() => post({ action: "reopen-step", stepId: step.id }, "Step reopened.")}>
                      Reopen
                    </button>
                  ) : (
                    <button type="button" className="fc-btn fc-btn-sm" onClick={() => post({ action: "complete-step", stepId: step.id }, "Step marked complete.")}>
                      Mark done
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </div>
          <div className="fc-card">
            <h3>Feature flags</h3>
            <ul className="fc-list">
              {state.features.map((feature) => (
                <li key={feature.name}>
                  <span className={`fc-pill ${feature.enabled ? "fc-pill-pass" : "fc-pill-warn"}`}>
                    {feature.enabled ? "on" : "off"}
                  </span>
                  <strong>{feature.title}</strong>
                  <code>{feature.env}</code>
                </li>
              ))}
            </ul>
          </div>
          <div className="fc-card">
            <h3>Deployment guide</h3>
            {state.guide.map((section) => (
              <details key={section.section}>
                <summary>{section.section}</summary>
                <p>{section.body}</p>
              </details>
            ))}
          </div>
          <Notice tone="warn">
            {state.boundaries.map((line) => (
              <p key={line}>{line}</p>
            ))}
          </Notice>
          <Notice tone={message.includes("permission") || message.includes("forbidden") || message.includes("Unknown") ? "danger" : "info"}>
            {message}
          </Notice>
        </>
      ) : null}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Branding
// ---------------------------------------------------------------------------
function BrandingPanel() {
  const [branding, setBranding] = useState(null);
  const [preview, setPreview] = useState(null);
  const [error, setError] = useState(null);
  const [message, setMessage] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState({ organizationName: "", greeting: "" });

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await api("/api/branding");
      setBranding(data.branding);
      setPreview(data.preview);
      setForm({
        organizationName: data.branding.organization_name,
        greeting: data.branding.greeting || "",
      });
      setError(null);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  async function save() {
    setSaving(true);
    setMessage("");
    try {
      const data = await api("/api/branding", {
        method: "POST",
        body: { organizationName: form.organizationName, greeting: form.greeting || null },
      });
      setBranding(data.branding);
      setPreview(data.preview);
      setMessage("Branding saved.");
    } catch (err) {
      setMessage(err.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <section aria-labelledby="fc-branding-heading">
      <h2 id="fc-branding-heading">Branding</h2>
      <p className="fc-muted">
        The IVR greeting and hold message use this organization name unless a number route supplies its
        own greeting. Obvious PHI patterns are rejected.
      </p>
      {loading ? <Loading /> : null}
      <ErrorOrDisabled error={error} title="Branding" onRetry={load} />
      {!loading && branding ? (
        <>
          <div className="fc-card">
            <div className="fc-grid">
              <label className="fc-field">
                <span>Organization name</span>
                <input
                  value={form.organizationName}
                  onChange={(event) => setForm({ ...form, organizationName: event.target.value })}
                  maxLength={80}
                />
              </label>
              <label className="fc-field">
                <span>Custom greeting opening (optional)</span>
                <input
                  value={form.greeting}
                  onChange={(event) => setForm({ ...form, greeting: event.target.value })}
                  maxLength={300}
                  placeholder="Leave blank for Thank you for calling …"
                />
              </label>
            </div>
            <button type="button" className="fc-btn fc-btn-primary" disabled={saving || !form.organizationName.trim()} onClick={save}>
              {saving ? "Saving…" : "Save branding"}
            </button>
          </div>
          {preview ? (
            <div className="fc-card">
              <h3>Preview</h3>
              <p><strong>IVR opening:</strong> {preview.greeting}</p>
              <p><strong>Hold message:</strong> {preview.hold_message}</p>
            </div>
          ) : null}
          <Notice tone={message.includes("required") || message.includes("PHI") || message.includes("permission") ? "danger" : "info"}>
            {message}
          </Notice>
        </>
      ) : null}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Shell
// ---------------------------------------------------------------------------
export default function FeatureConsole() {
  const [tab, setTab] = useState("recording");
  const [context, setContext] = useState({ calls: [], queues: [], viewer: null });
  const [loadError, setLoadError] = useState("");

  useEffect(() => {
    let active = true;
    Promise.all([
      api("/api/state"),
      api("/api/calls/finished").catch(() => ({
        calls: [],
        legs: [],
        callbacks: [],
      })),
    ])
      .then(([data, finished]) => {
        if (!active) return;
        const snapshot = mergeSnapshotWithFinished(data.snapshot || {}, [
          finished,
        ]);
        setContext({
          calls: snapshot.calls || [],
          queues: snapshot.queues || [],
          viewer: data.viewer || null,
        });
      })
      .catch((err) => {
        if (active) setLoadError(err.message);
      });
    return () => {
      active = false;
    };
  }, []);

  return (
    <div className="fc" data-theme="system">
      <header className="fc-header">
        <div>
          <p className="fc-kicker">Contact center · optional features</p>
          <h1>Feature console</h1>
          <p className="fc-muted">
            Every optional feature is off by default behind a server-side flag. Disabled features show a
            clear notice and change nothing.
            {context.viewer?.role ? ` Signed in as ${context.viewer.name || context.viewer.role} (${context.viewer.role}).` : ""}
          </p>
        </div>
        <a className="fc-btn" href="/">
          Back to workspace
        </a>
      </header>
      {loadError ? <Notice tone="danger">{loadError}</Notice> : null}
      <div className="fc-tabs" role="tablist" aria-label="Optional features">
        {TABS.map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            id={`fc-tab-${id}`}
            aria-selected={tab === id}
            aria-controls={`fc-panel-${id}`}
            className={`fc-tab ${tab === id ? "is-active" : ""}`}
            onClick={() => setTab(id)}
          >
            {label}
          </button>
        ))}
      </div>
      <main className="fc-main" id={`fc-panel-${tab}`} role="tabpanel" aria-labelledby={`fc-tab-${tab}`}>
        {tab === "recording" ? <RecordingPanel calls={context.calls} /> : null}
        {tab === "ai" ? <AiPanel calls={context.calls} queues={context.queues} /> : null}
        {tab === "messaging" ? <MessagingPanel /> : null}
        {tab === "channels" ? <ChannelsPanel /> : null}
        {tab === "customers" ? <CustomersPanel /> : null}
        {tab === "onboarding" ? <OnboardingPanel /> : null}
        {tab === "branding" ? <BrandingPanel /> : null}
      </main>
    </div>
  );
}
