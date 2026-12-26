import { sql } from "./db.mjs";
import { createThread, insertMessage } from "./message-engine.mjs";

// Phase 4 keeps patient messaging to two minimum-necessary templates only.
// Do not add diagnosis, medication, visit type, clinician name, address, or balance.
export const PATIENT_TEMPLATES = {
  scheduling:
    "Contact Center: you have an appointment scheduled. Reply C to confirm or call us to reschedule.",
  billing:
    "Contact Center: you have a billing notice. Sign in to the portal to view it.",
};

export const PATIENT_TEMPLATE_KEYS = Object.keys(PATIENT_TEMPLATES);

export const PATIENT_DEMO_REPLIES = {
  scheduling: "C",
  billing: "OK",
};

export const DEMO_PATIENT_LINE = "+14155550194";

// Fictional patient records use the reserved 555 range. One has no SMS consent
// so a demo user can see the send refusal.
export const SAMPLE_PATIENTS = [
  {
    id: "pat_thompson",
    label: "Avery Thompson",
    phone_number: "+14155550184",
    sms_consent: true,
  },
  {
    id: "pat_morgan",
    label: "Casey Morgan",
    phone_number: "+14155550185",
    sms_consent: true,
  },
  {
    id: "pat_blake",
    label: "Devon Blake",
    phone_number: "+14155550186",
    sms_consent: false,
  },
];

const OPT_OUT_KEYWORDS = new Set([
  "STOP",
  "STOPALL",
  "UNSUBSCRIBE",
  "CANCEL",
  "END",
  "QUIT",
  "REVOKE",
  "OPTOUT",
]);

export function isOptOutKeyword(text) {
  const normalized = String(text ?? "")
    .trim()
    .toUpperCase()
    .replace(/[.!?]+$/g, "");
  return OPT_OUT_KEYWORDS.has(normalized);
}

export function isConfirmKeyword(text) {
  return (
    String(text ?? "")
      .trim()
      .toUpperCase()
      .replace(/[.!]+$/g, "") === "C"
  );
}

export function getTemplate(templateKey) {
  const key = String(templateKey ?? "").trim().toLowerCase();
  return PATIENT_TEMPLATES[key] ? { key, body: PATIENT_TEMPLATES[key] } : null;
}

export async function ensurePatientRecordsSeeded() {
  for (const patient of SAMPLE_PATIENTS) {
    await sql(
      `insert into patient_records (id, label, phone_number, sms_consent)
       values ($1,$2,$3,$4)
       on conflict (id) do nothing`,
      [patient.id, patient.label, patient.phone_number, patient.sms_consent],
    );
  }
}

export async function resetPatientRecordsForTests() {
  await sql("delete from patient_records").catch(() => {});
  await ensurePatientRecordsSeeded();
}

export async function listPatients() {
  return sql(
    `select id, label, phone_number, sms_consent, opted_out, opted_out_at, created_at, updated_at
     from patient_records
     order by id asc`,
  );
}

export async function getPatientById(patientId) {
  if (!patientId) return null;
  const rows = await sql(
    `select id, label, phone_number, sms_consent, opted_out, opted_out_at, created_at, updated_at
     from patient_records where id = $1`,
    [patientId],
  );
  return rows[0] ?? null;
}

export async function getPatientByPhone(phoneNumber) {
  if (!phoneNumber) return null;
  const rows = await sql(
    `select id, label, phone_number, sms_consent, opted_out, opted_out_at, created_at, updated_at
     from patient_records where phone_number = $1`,
    [phoneNumber],
  );
  return rows[0] ?? null;
}

export async function setPatientConsent(patientId, consent) {
  const rows = await sql(
    `update patient_records
     set sms_consent = $2, updated_at = $3
     where id = $1
     returning id, label, phone_number, sms_consent, opted_out, opted_out_at, created_at, updated_at`,
    [patientId, Boolean(consent), new Date().toISOString()],
  );
  return rows[0] ?? null;
}

export async function markPatientOptedOut(patientId) {
  const rows = await sql(
    `update patient_records
     set opted_out = true, opted_out_at = coalesce(opted_out_at, $2), updated_at = $3
     where id = $1
     returning id, label, phone_number, sms_consent, opted_out, opted_out_at, created_at, updated_at`,
    [patientId, new Date().toISOString(), new Date().toISOString()],
  );
  return rows[0] ?? null;
}

export async function findPatientThread(patientId) {
  const rows = await sql(
    `select * from message_threads
     where kind = 'patient' and patient_id = $1
     order by updated_at desc limit 1`,
    [patientId],
  );
  return rows[0] ?? null;
}

export async function findOrCreatePatientThread(patient, fromNumber = null) {
  const existing = await findPatientThread(patient.id);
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
    kind: "patient",
    title: `Patient messages · ${patient.label}`,
    patientId: patient.id,
    contactNumber: patient.phone_number,
    fromNumber,
  });
}

export async function recordInboundPatientReply({
  patient,
  text,
  providerId = null,
  fromNumber = null,
}) {
  const thread = await findOrCreatePatientThread(patient, fromNumber);
  const body = String(text ?? "").trim() || "(empty message)";
  const message = await insertMessage({
    threadId: thread.id,
    direction: "inbound",
    body,
    status: "received",
    category: "patient",
    providerMessageId: providerId,
  });
  let optedOut = false;
  if (isOptOutKeyword(body)) {
    await markPatientOptedOut(patient.id);
    optedOut = true;
  }
  return {
    thread,
    message,
    optedOut,
    confirmed: isConfirmKeyword(body),
    patient: await getPatientById(patient.id),
  };
}
