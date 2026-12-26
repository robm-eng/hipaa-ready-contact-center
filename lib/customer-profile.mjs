// Customer profile with full interaction history.
// Off by default behind the `customer_profile` server-side flag.
import { sql } from "./db.mjs";
import { assertFeature } from "./features.mjs";
import { normalizePhoneInput } from "./phone.mjs";
import { readVisibility } from "./access.mjs";

function httpError(message, status, code) {
  return Object.assign(new Error(message), { status, code });
}

function timeOf(value) {
  const parsed = Date.parse(value ?? "");
  return Number.isFinite(parsed) ? parsed : 0;
}

function publicCall(call) {
  return {
    id: call.id,
    direction: call.direction,
    state: call.state,
    queue_id: call.queue_id ?? null,
    queue_name: call.queue_name ?? null,
    caller_number: call.caller_number ?? null,
    caller_label: call.caller_label ?? null,
    agent_id: call.agent_id ?? null,
    disposition: call.disposition ?? null,
    notes: call.notes ?? null,
    created_at: call.created_at,
    connected_at: call.connected_at ?? null,
    ended_at: call.ended_at ?? null,
    wait_seconds: call.queue_entered_at && call.connected_at
      ? Math.max(0, Math.round((timeOf(call.connected_at) - timeOf(call.queue_entered_at)) / 1000))
      : null,
    talk_seconds: call.connected_at && call.ended_at
      ? Math.max(0, Math.round((timeOf(call.ended_at) - timeOf(call.connected_at)) / 1000))
      : null,
  };
}

export async function getCustomerProfile({
  number,
  label,
  engine,
  snapshot: providedSnapshot,
  viewer = null,
  limit = 200,
} = {}) {
  assertFeature("customer_profile");
  const reads = viewer == null ? readVisibility({ role: "admin" }) : readVisibility(viewer);
  const rawNumber = String(number ?? "").trim();
  const rawLabel = String(label ?? "").trim().toLowerCase();
  if (!rawNumber && !rawLabel) {
    throw httpError("Provide a phone number or a customer label to build a profile", 400, "CUSTOMER_IDENTIFIER_REQUIRED");
  }
  let normalized = rawNumber;
  if (rawNumber) {
    normalized = normalizePhoneInput(rawNumber);
    if (!normalized) throw httpError("Phone number is not valid", 400, "INVALID_PHONE_NUMBER");
  }
  const matchesNumber = (value) => Boolean(normalized) && normalizePhoneInput(value) === normalized;
  const matchesLabel = (value) =>
    Boolean(rawLabel) && String(value ?? "").toLowerCase().includes(rawLabel);
  const max = Math.min(500, Math.max(1, Number(limit) || 200));

  const snapshot =
    providedSnapshot ?? engine?.snapshot?.() ?? { calls: [], callbacks: [], queues: [] };
  const queueNames = new Map((snapshot.queues ?? []).map((queue) => [queue.id, queue.name]));

  const calls = (snapshot.calls ?? [])
    .filter((call) => reads.call(call))
    .filter((call) => matchesNumber(call.caller_number) || matchesLabel(call.caller_label))
    .map((call) => publicCall({ ...call, queue_name: queueNames.get(call.queue_id) ?? null }));

  const callbacks = (snapshot.callbacks ?? [])
    .filter((callback) => reads.callback(callback))
    .filter((callback) => matchesNumber(callback.phone) || matchesLabel(callback.name))
    .map((callback) => ({
      id: callback.id,
      phone: callback.phone ?? null,
      name: callback.name ?? null,
      reason: callback.reason ?? null,
      queue_id: callback.queue_id ?? null,
      status: callback.status,
      created_at: callback.created_at,
      completed_at: callback.completed_at ?? null,
    }));

  const patientRows = normalized
    ? await sql("select id, label, phone_number, sms_consent, opted_out, created_at from patient_records where phone_number = $1", [normalized])
    : [];
  const patient = patientRows[0] ?? null;

  const threadClauses = [];
  const threadParams = [];
  if (normalized) {
    threadParams.push(normalized);
    threadClauses.push(`t.contact_number = $${threadParams.length}`);
  }
  if (patient?.id) {
    threadParams.push(patient.id);
    threadClauses.push(`t.patient_id = $${threadParams.length}`);
  }
  if (rawLabel) {
    threadParams.push(`%${rawLabel.slice(0, 80)}%`);
    threadClauses.push(`lower(t.title) like $${threadParams.length}`);
  }
  const threadRows = threadClauses.length
    ? await sql(
        `select t.id, t.kind, t.title, t.contact_number, t.clinician_id, t.patient_id,
                t.assigned_to, t.unread_count, t.priority, t.created_at, t.updated_at,
                (select count(*) from messages m where m.thread_id = t.id) as message_count,
                (select body from messages m where m.thread_id = t.id order by m.created_at desc, m.id desc limit 1) as last_body,
                (select status from messages m where m.thread_id = t.id order by m.created_at desc, m.id desc limit 1) as last_status
         from message_threads t
         where ${threadClauses.join(" or ")}
         order by t.updated_at desc limit 100`,
        threadParams,
      )
    : [];
  const threads = threadRows.filter((thread) => reads.messageThread(thread));

  const faxClauses = [];
  const faxParams = [];
  if (normalized) {
    faxParams.push(normalized);
    faxClauses.push(`from_number = $${faxParams.length}`, `to_number = $${faxParams.length}`);
  }
  if (rawLabel) {
    faxParams.push(`%${rawLabel.slice(0, 80)}%`);
    faxClauses.push(`lower(coalesce(document_label, '')) like $${faxParams.length}`);
  }
  const faxRows = faxClauses.length
    ? await sql(
        `select id, fax_id, status, direction, from_number, to_number, page_count, document_label,
                review_status, assigned_to, received_at, updated_at
         from referral_faxes where ${faxClauses.join(" or ")} order by received_at desc limit 50`,
        faxParams,
      )
    : [];
  const faxes = faxRows.filter((fax) => reads.fax(fax));

  const timeline = [];
  for (const call of calls) {
    timeline.push({
      type: "call",
      id: call.id,
      at: call.ended_at || call.connected_at || call.created_at,
      summary: `${call.direction === "inbound" ? "Inbound" : "Outbound"} call · ${call.state}${call.disposition ? ` · ${call.disposition}` : ""}`,
      detail: {
        queue_name: call.queue_name,
        caller_label: call.caller_label,
        agent_id: call.agent_id,
        talk_seconds: call.talk_seconds,
      },
    });
  }
  for (const callback of callbacks) {
    timeline.push({
      type: "callback",
      id: callback.id,
      at: callback.completed_at || callback.created_at,
      summary: `Callback · ${callback.status}`,
      detail: { reason: callback.reason, queue_id: callback.queue_id },
    });
  }
  for (const thread of threads) {
    timeline.push({
      type: "message_thread",
      id: thread.id,
      at: thread.updated_at || thread.created_at,
      summary: `${thread.kind === "patient" ? "Patient" : "Clinician"} SMS thread · ${Number(thread.message_count ?? 0)} messages`,
      detail: { assigned_to: thread.assigned_to ?? null, unread_count: Number(thread.unread_count ?? 0), title: thread.title },
    });
  }
  for (const fax of faxes) {
    timeline.push({
      type: "fax",
      id: fax.id,
      at: fax.updated_at || fax.received_at,
      summary: `${fax.direction === "inbound" ? "Inbound" : "Outbound"} fax · ${fax.status}`,
      detail: { pages: Number(fax.page_count ?? 0), review_status: fax.review_status ?? null },
    });
  }
  timeline.sort((a, b) => timeOf(b.at) - timeOf(a.at));
  const bounded = timeline.slice(0, max);

  return {
    identifier: { number: normalized || null, label: rawLabel || null },
    summary: {
      calls: calls.length,
      callbacks: callbacks.length,
      threads: threads.length,
      faxes: faxes.length,
      timeline_entries: timeline.length,
      returned_timeline_entries: bounded.length,
      open_callbacks: callbacks.filter((callback) => ["pending", "calling"].includes(callback.status)).length,
    },
    patient: patient
      ? {
          id: patient.id,
          label: patient.label,
          phone_number: patient.phone_number,
          sms_consent: Boolean(patient.sms_consent),
          opted_out: Boolean(patient.opted_out),
        }
      : null,
    calls,
    callbacks,
    messageThreads: threads.map((thread) => ({
      ...thread,
      unread_count: Number(thread.unread_count ?? 0),
      priority: Number(thread.priority ?? 0),
      message_count: Number(thread.message_count ?? 0),
    })),
    faxes,
    timeline: bounded,
  };
}
