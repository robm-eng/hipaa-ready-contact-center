// Web chat and email channels with PHI use disabled.
// Off by default behind the `chat_email_channels` server-side flag.
// Telnyx's HIPAA guide sets requirements for email and chat but does not state
// they are eligible; PHI can never be enabled here and outbound email is not
// transmitted (recorded as a draft) pending written confirmation from Telnyx.
import { sql } from "./db.mjs";
import { newId } from "./ids.mjs";
import { assertFeature } from "./features.mjs";
import { assertNoLikelyPhi } from "./phi-guard.mjs";
import { writeAudit } from "./auth.mjs";

export const CHANNELS = ["web_chat", "email"];
export const CHANNEL_PHI_WARNING =
  "Web chat and email are built with PHI use disabled. Telnyx has not confirmed these channels are HIPAA-eligible; do not send PHI. Outbound email is stored as a draft and is not transmitted.";

function httpError(message, status, code) {
  return Object.assign(new Error(message), { status, code });
}

export function shapeChannelThread(row) {
  if (!row) return null;
  return {
    id: row.id,
    channel: row.channel,
    subject: row.subject ?? null,
    contact_label: row.contact_label ?? null,
    contact_address: row.contact_address ?? null,
    status: row.status,
    phi_enabled: false,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function shapeChannelMessage(row) {
  if (!row) return null;
  return {
    id: row.id,
    thread_id: row.thread_id,
    direction: row.direction,
    body: row.body,
    status: row.status,
    created_at: row.created_at,
  };
}

export async function listChannelThreads({ channel = null, status = null } = {}) {
  assertFeature("chat_email_channels");
  const clauses = [];
  const params = [];
  if (channel) {
    const value = String(channel);
    if (!CHANNELS.includes(value)) throw httpError("Unknown channel", 400, "CHANNEL_INVALID");
    params.push(value);
    clauses.push(`channel = $${params.length}`);
  }
  if (status) {
    params.push(String(status));
    clauses.push(`status = $${params.length}`);
  }
  const where = clauses.length ? ` where ${clauses.join(" and ")}` : "";
  const rows = await sql(`select * from channel_threads${where} order by updated_at desc limit 200`, params);
  return rows.map(shapeChannelThread);
}

export async function getChannelThread(threadId) {
  assertFeature("chat_email_channels");
  const rows = await sql("select * from channel_threads where id = $1", [threadId]);
  if (!rows[0]) return null;
  const messages = await sql(
    "select * from channel_messages where thread_id = $1 order by created_at asc, id asc",
    [threadId],
  );
  return { ...shapeChannelThread(rows[0]), messages: messages.map(shapeChannelMessage) };
}

export async function createChannelThread(
  { channel, subject = null, contactLabel = null, contactAddress = null, phiEnabled = false } = {},
  { actor = null } = {},
) {
  assertFeature("chat_email_channels");
  const selected = String(channel ?? "").trim();
  if (!CHANNELS.includes(selected)) throw httpError("channel must be web_chat or email", 400, "CHANNEL_INVALID");
  if (phiEnabled === true) {
    throw httpError(
      "PHI use is disabled for web chat and email until Telnyx confirms eligibility in writing.",
      400,
      "PHI_CHANNELS_DISABLED",
    );
  }
  const subjectText = subject == null ? null : String(subject).trim().slice(0, 200);
  const labelText = contactLabel == null ? null : String(contactLabel).trim().slice(0, 100);
  const addressText = contactAddress == null ? null : String(contactAddress).trim().slice(0, 200);
  if (subjectText) assertNoLikelyPhi(subjectText, "Channel subject");
  if (labelText) assertNoLikelyPhi(labelText, "Channel contact label");
  if (selected === "email" && addressText && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addressText)) {
    throw httpError("Email channel contactAddress must be an email address", 400, "INVALID_EMAIL");
  }
  const id = newId("ch");
  const rows = await sql(
    `insert into channel_threads (id, channel, subject, contact_label, contact_address, status, phi_enabled)
     values ($1,$2,$3,$4,$5,'open',0) returning *`,
    [id, selected, subjectText, labelText, addressText],
  );
  await writeAudit({
    userId: actor?.id ?? null,
    role: actor?.role ?? null,
    action: "channel.thread_created",
    resource: id,
    detail: `${selected} thread created with PHI disabled`,
  });
  return shapeChannelThread(rows[0]);
}

export async function addChannelMessage(
  { threadId, direction = "inbound", body, actor = null } = {},
  { internal = false } = {},
) {
  if (!internal) assertFeature("chat_email_channels");
  if (!threadId) throw httpError("threadId is required", 400, "THREAD_REQUIRED");
  const threads = await sql("select * from channel_threads where id = $1", [threadId]);
  const thread = threads[0];
  if (!thread) throw httpError("Channel thread not found", 404, "THREAD_NOT_FOUND");
  if (thread.status === "closed") throw httpError("Channel thread is closed", 409, "THREAD_CLOSED");
  const dir = direction === "outbound" ? "outbound" : "inbound";
  const text = String(body ?? "").trim();
  if (!text) throw httpError("Message body is required", 400, "MESSAGE_BODY_REQUIRED");
  if (text.length > 4000) throw httpError("Message body is too long", 400, "MESSAGE_TOO_LONG");
  assertNoLikelyPhi(text, "Channel message");
  let status = "received";
  if (dir === "outbound") {
    // No external email delivery: mail is stored as a draft pending Telnyx
    // written confirmation. Web chat replies stay inside the app.
    status = thread.channel === "email" ? "draft_not_sent" : "delivered_in_app";
  }
  const id = newId("chm");
  const rows = await sql(
    `insert into channel_messages (id, thread_id, direction, body, status)
     values ($1,$2,$3,$4,$5) returning *`,
    [id, threadId, dir, text, status],
  );
  await sql("update channel_threads set updated_at = $2 where id = $1", [threadId, new Date().toISOString()]);
  await writeAudit({
    userId: actor?.id ?? null,
    role: actor?.role ?? null,
    action: dir === "outbound" ? "channel.reply_recorded" : "channel.message_received",
    resource: threadId,
    detail: `${thread.channel} ${dir} message status=${status}`,
  });
  return {
    message: shapeChannelMessage(rows[0]),
    thread: shapeChannelThread({ ...thread, updated_at: rows[0].created_at }),
    delivery: {
      transmitted: false,
      reason:
        thread.channel === "email"
          ? "Outbound email is stored as a draft (not sent) because email eligibility and PHI controls require written Telnyx confirmation."
          : "Web chat replies are stored for the in-app widget; no external messaging provider is contacted.",
    },
  };
}

export async function closeChannelThread(threadId, { actor = null } = {}) {
  assertFeature("chat_email_channels");
  const rows = await sql("select * from channel_threads where id = $1", [threadId]);
  if (!rows[0]) throw httpError("Channel thread not found", 404, "THREAD_NOT_FOUND");
  const updated = await sql(
    "update channel_threads set status = 'closed', updated_at = $2 where id = $1 returning *",
    [threadId, new Date().toISOString()],
  );
  await writeAudit({
    userId: actor?.id ?? null,
    role: actor?.role ?? null,
    action: "channel.thread_closed",
    resource: threadId,
    detail: "Channel thread closed",
  });
  return shapeChannelThread(updated[0]);
}
