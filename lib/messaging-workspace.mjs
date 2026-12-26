// Unified messaging workspace reusing the existing SMS threads and senders.
// Off by default behind the `unified_messaging` server-side flag.
import { sql } from "./db.mjs";
import { assertFeature } from "./features.mjs";
import { writeAudit } from "./auth.mjs";
import { sendClinicianMessage, sendPatientMessage } from "./messages.mjs";
import { personLoginEnabled } from "./access.mjs";
import { listPeople } from "./people.mjs";

function httpError(message, status, code) {
  return Object.assign(new Error(message), { status, code });
}

function shapeThread(row) {
  if (!row) return null;
  return {
    ...row,
    assigned_to: row.assigned_to ?? null,
    unread_count: Number(row.unread_count ?? 0),
    priority: Number(row.priority ?? 0),
  };
}

function threadSelect() {
  return `select t.*,
    (select body from messages m where m.thread_id = t.id order by m.created_at desc, m.id desc limit 1) as last_body,
    (select status from messages m where m.thread_id = t.id order by m.created_at desc, m.id desc limit 1) as last_status,
    (select direction from messages m where m.thread_id = t.id order by m.created_at desc, m.id desc limit 1) as last_direction,
    (select count(*) from messages m where m.thread_id = t.id) as message_count,
    (select created_at from messages m where m.thread_id = t.id order by m.created_at desc, m.id desc limit 1) as last_at
    from message_threads t`;
}

export async function listUnifiedThreads({
  kind = null,
  assignedTo = null,
  unreadOnly = false,
  priority = null,
  search = null,
} = {}) {
  assertFeature("unified_messaging");
  const clauses = [];
  const params = [];
  if (kind) {
    params.push(kind);
    clauses.push(`t.kind = $${params.length}`);
  }
  if (assignedTo === "unassigned") {
    clauses.push("(t.assigned_to is null or t.assigned_to = '')");
  } else if (assignedTo) {
    params.push(assignedTo);
    clauses.push(`t.assigned_to = $${params.length}`);
  }
  if (unreadOnly) clauses.push("coalesce(t.unread_count, 0) > 0");
  if (priority !== null && priority !== undefined && priority !== "") {
    params.push(Number(priority));
    clauses.push(`coalesce(t.priority, 0) = $${params.length}`);
  }
  if (search) {
    params.push(`%${String(search).slice(0, 80)}%`);
    clauses.push(`(t.title like $${params.length} or t.contact_number like $${params.length})`);
  }
  const where = clauses.length ? ` where ${clauses.join(" and ")}` : "";
  const rows = await sql(
    `${threadSelect()}${where} order by coalesce(t.priority, 0) desc, t.updated_at desc limit 200`,
    params,
  );
  return rows.map(shapeThread);
}

export async function getUnifiedThread(threadId) {
  assertFeature("unified_messaging");
  const rows = await sql(`${threadSelect()} where t.id = $1`, [threadId]);
  if (!rows[0]) return null;
  const messages = await sql(
    "select * from messages where thread_id = $1 order by created_at asc, id asc",
    [threadId],
  );
  return { ...shapeThread(rows[0]), messages };
}

export async function messagingSummary() {
  assertFeature("unified_messaging");
  const rows = await sql(
    `select
       count(*) as total,
       sum(case when coalesce(unread_count, 0) > 0 then 1 else 0 end) as unread_threads,
       coalesce(sum(unread_count), 0) as unread_messages,
       sum(case when assigned_to is null or assigned_to = '' then 1 else 0 end) as unassigned
     from message_threads`,
  );
  const row = rows[0] ?? {};
  return {
    total: Number(row.total ?? 0),
    unread_threads: Number(row.unread_threads ?? 0),
    unread_messages: Number(row.unread_messages ?? 0),
    unassigned: Number(row.unassigned ?? 0),
  };
}

async function requireThread(threadId) {
  if (!threadId) throw httpError("threadId is required", 400, "THREAD_REQUIRED");
  const rows = await sql("select * from message_threads where id = $1", [threadId]);
  if (!rows[0]) throw httpError("Thread not found", 404, "THREAD_NOT_FOUND");
  return shapeThread(rows[0]);
}

export async function assignThread(threadId, assignedTo, { actor = null } = {}) {
  assertFeature("unified_messaging");
  await requireThread(threadId);
  let value = null;
  if (assignedTo != null && String(assignedTo).trim() !== "") {
    const candidate = String(assignedTo).trim();
    const users = await sql("select id from users where id = $1 or username = $2 limit 1", [candidate, candidate]);
    let found = users[0] ?? null;
    if (!found && personLoginEnabled()) {
      // Signed-in people live in Center records, not the legacy users table.
      const people = await listPeople();
      const person = people.find((item) => item.id === candidate || item.username === candidate);
      if (person) found = { id: person.id };
    }
    if (!found) throw httpError("Assigned user not found", 404, "USER_NOT_FOUND");
    value = found.id;
  }
  const rows = await sql(
    "update message_threads set assigned_to = $2, updated_at = $3 where id = $1 returning *",
    [threadId, value, new Date().toISOString()],
  );
  await writeAudit({
    userId: actor?.id ?? null,
    role: actor?.role ?? null,
    action: "inbox.assigned",
    resource: threadId,
    detail: value ? "Thread assigned" : "Thread unassigned",
  });
  return shapeThread(rows[0]);
}

export async function setThreadPriority(threadId, priority, { actor = null } = {}) {
  assertFeature("unified_messaging");
  await requireThread(threadId);
  const value = Number(priority);
  if (!Number.isInteger(value) || value < 0 || value > 3) {
    throw httpError("priority must be an integer from 0 to 3", 400, "INVALID_PRIORITY");
  }
  const rows = await sql(
    "update message_threads set priority = $2, updated_at = $3 where id = $1 returning *",
    [threadId, value, new Date().toISOString()],
  );
  await writeAudit({
    userId: actor?.id ?? null,
    role: actor?.role ?? null,
    action: "inbox.priority_changed",
    resource: threadId,
    detail: `Priority set to ${value}`,
  });
  return shapeThread(rows[0]);
}

export async function markThreadRead(threadId, { actor = null } = {}) {
  assertFeature("unified_messaging");
  await requireThread(threadId);
  const rows = await sql(
    "update message_threads set unread_count = 0, updated_at = $2 where id = $1 returning *",
    [threadId, new Date().toISOString()],
  );
  return shapeThread(rows[0]);
}

export async function replyToUnifiedThread({ threadId, body, template, actor = null } = {}) {
  assertFeature("unified_messaging");
  const thread = await requireThread(threadId);
  if (thread.kind === "clinician") {
    if (!thread.clinician_id || !thread.contact_number) {
      throw httpError("Clinician thread is missing clinician or contact number", 409, "THREAD_INCOMPLETE");
    }
    const result = await sendClinicianMessage({
      clinicianId: thread.clinician_id,
      patientNumber: thread.contact_number,
      body,
      contactName: thread.title,
    });
    await writeAudit({
      userId: actor?.id ?? null,
      role: actor?.role ?? null,
      action: "inbox.replied",
      resource: threadId,
      detail: `Clinician SMS reply ok=${result.ok}`,
    });
    return { ...result, unifiedThreadId: threadId };
  }
  if (thread.kind === "patient") {
    // Patient texts stay on the minimum-necessary templates; arbitrary bodies
    // are refused here so the unified inbox cannot bypass the template guard.
    if (body && !template) {
      throw httpError(
        "Patient threads only send the scheduling or billing templates. Choose a template instead of writing a custom message.",
        400,
        "PATIENT_TEMPLATE_REQUIRED",
      );
    }
    const result = await sendPatientMessage({
      patientId: thread.patient_id || undefined,
      patientNumber: thread.patient_id ? undefined : thread.contact_number || undefined,
      template: template || body,
    });
    await writeAudit({
      userId: actor?.id ?? null,
      role: actor?.role ?? null,
      action: "inbox.replied",
      resource: threadId,
      detail: `Patient SMS template reply ok=${result.ok}`,
    });
    return { ...result, unifiedThreadId: threadId };
  }
  throw httpError(`Unsupported thread kind: ${thread.kind}`, 400, "THREAD_KIND_UNSUPPORTED");
}
