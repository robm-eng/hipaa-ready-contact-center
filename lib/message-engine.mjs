import { sql } from "./db.mjs";
import { newId } from "./ids.mjs";

export const CLINICIAN_DEMO_REPLY =
  "Received. This is a fictional sample reply for the demo thread.";

function threadSelect() {
  return `select t.*,
    (select body from messages m where m.thread_id = t.id order by m.created_at desc, m.id desc limit 1) as last_body,
    (select status from messages m where m.thread_id = t.id order by m.created_at desc, m.id desc limit 1) as last_status,
    (select direction from messages m where m.thread_id = t.id order by m.created_at desc, m.id desc limit 1) as last_direction,
    (select count(*) from messages m where m.thread_id = t.id) as message_count,
    (select created_at from messages m where m.thread_id = t.id order by m.created_at desc, m.id desc limit 1) as last_at
    from message_threads t`;
}

export async function listThreads(kind = null) {
  if (kind) {
    return sql(`${threadSelect()} where t.kind = $1 order by t.updated_at desc`, [kind]);
  }
  return sql(`${threadSelect()} order by t.updated_at desc`);
}

export async function getThread(threadId) {
  const threads = await sql("select * from message_threads where id = $1", [threadId]);
  if (!threads[0]) return null;
  const messages = await sql(
    "select * from messages where thread_id = $1 order by created_at asc, id asc",
    [threadId],
  );
  return { ...threads[0], messages };
}

export async function createThread({
  kind = "clinician",
  title,
  clinicianId = null,
  patientId = null,
  contactNumber = null,
  fromNumber = null,
}) {
  const id = newId("thr");
  const rows = await sql(
    `insert into message_threads (id, kind, title, clinician_id, patient_id, contact_number, from_number)
     values ($1,$2,$3,$4,$5,$6,$7)
     returning *`,
    [id, kind, title || "New thread", clinicianId, patientId, contactNumber, fromNumber],
  );
  return rows[0];
}

export async function findThreadByContact(contactNumber, kind = null) {
  const rows = kind
    ? await sql(
        "select * from message_threads where contact_number = $1 and kind = $2 order by updated_at desc limit 1",
        [contactNumber, kind],
      )
    : await sql(
        "select * from message_threads where contact_number = $1 order by updated_at desc limit 1",
        [contactNumber],
      );
  return rows[0] ?? null;
}

export async function findClinicianThread({ clinicianId, contactNumber }) {
  const rows = await sql(
    `select * from message_threads
     where kind = 'clinician' and clinician_id = $1 and contact_number = $2
     order by updated_at desc limit 1`,
    [clinicianId, contactNumber],
  );
  return rows[0] ?? null;
}

export async function findOrCreateClinicianThread({
  clinicianId,
  clinicianName,
  fromNumber = null,
  contactNumber,
  contactName = null,
}) {
  const existing = await findClinicianThread({ clinicianId, contactNumber });
  if (existing) {
    if (fromNumber && existing.from_number !== fromNumber) {
      const updated = await sql(
        "update message_threads set from_number = $2, updated_at = $3 where id = $1 returning *",
        [existing.id, fromNumber, new Date().toISOString()],
      );
      return updated[0];
    }
    return existing;
  }
  return createThread({
    kind: "clinician",
    title: `${clinicianName} · ${contactName || contactNumber}`,
    clinicianId,
    contactNumber,
    fromNumber,
  });
}

export async function insertMessage({
  threadId,
  direction,
  body,
  status,
  category = null,
  providerMessageId = null,
}) {
  const id = newId("msg");
  const rows = await sql(
    `insert into messages (id, thread_id, direction, body, status, category, provider_message_id)
     values ($1,$2,$3,$4,$5,$6,$7)
     returning *`,
    [id, threadId, direction, body, status, category, providerMessageId],
  );
  if (direction === "inbound") {
    await sql(
      "update message_threads set updated_at = $2, unread_count = coalesce(unread_count, 0) + 1 where id = $1",
      [threadId, new Date().toISOString()],
    );
  } else {
    await sql("update message_threads set updated_at = $2 where id = $1", [threadId, new Date().toISOString()]);
  }
  return rows[0];
}

export async function setMessageStatus(messageId, status) {
  const rows = await sql(
    "update messages set status = $2, updated_at = $3 where id = $1 returning *",
    [messageId, status, new Date().toISOString()],
  );
  return rows[0] ?? null;
}

export async function updateMessageStatusByProviderId(providerMessageId, status) {
  const rows = await sql(
    "update messages set status = $2, updated_at = $3 where provider_message_id = $1 returning *",
    [providerMessageId, status, new Date().toISOString()],
  );
  return rows[0] ?? null;
}
