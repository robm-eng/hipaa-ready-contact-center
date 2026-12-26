import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import {
  ensureRuntime,
  resetRuntimeForTests,
  handleMessagingWebhook,
  sendPatientMessage,
  sendClinicianMessage,
  receivePatientReply,
} from "./helpers/center-harness.mjs";
import { signedInCookie } from "./helpers/person.mjs";
import {
  PATIENT_TEMPLATES,
  listPatients,
  getPatientById,
  setPatientConsent,
} from "../lib/patient-messaging.mjs";
import { sql } from "../lib/db.mjs";
import { logger } from "../lib/logger.mjs";
import { GET as patientMessagesGET, POST as patientMessagesPOST } from "../app/api/patient-messages/route.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const SCHEDULING =
  "Contact Center: you have an appointment scheduled. Reply C to confirm or call us to reschedule.";
const BILLING =
  "Contact Center: you have a billing notice. Sign in to the portal to view it.";

function postRequest(url, body, cookie) {
  return new Request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  });
}

function getRequest(url, cookie) {
  return new Request(url, { headers: cookie ? { cookie } : {} });
}

async function patientThreadMessages(patientId) {
  const rows = await sql(
    `select m.id, m.direction, m.body, m.status, m.category
     from messages m
     join message_threads t on t.id = m.thread_id
     where t.kind = 'patient' and t.patient_id = $1
     order by m.created_at asc, m.id asc`,
    [patientId],
  );
  return rows;
}

async function walk(dir, files = []) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (["node_modules", ".next", ".git", ".pglite"].includes(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await walk(full, files);
    else files.push(full);
  }
  return files;
}

test("patient templates are exactly the two minimum-necessary messages and contain no clinical or billing detail", () => {
  assert.deepEqual(Object.keys(PATIENT_TEMPLATES).sort(), ["billing", "scheduling"]);
  assert.equal(PATIENT_TEMPLATES.scheduling, SCHEDULING);
  assert.equal(PATIENT_TEMPLATES.billing, BILLING);
  for (const text of Object.values(PATIENT_TEMPLATES)) {
    const lower = text.toLowerCase();
    for (const forbidden of [
      "diagnos",
      "medic",
      "prescription",
      "visit type",
      "clinician",
      "address",
      "balance",
      "physician",
      "nurse",
      "dr.",
    ]) {
      assert.equal(lower.includes(forbidden), false, `template must not include ${forbidden}`);
    }
  }
});

test("missing consent on the patient record refuses the send and nothing is queued", async () => {
  await resetRuntimeForTests();
  await ensureRuntime();
  const patient = await getPatientById("pat_blake");
  assert.equal(patient.sms_consent, false);
  assert.equal(patient.opted_out, false);

  const result = await sendPatientMessage({ patientId: "pat_blake", template: "scheduling" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "missing_consent");
  assert.match(result.error, /consent/i);
  assert.equal((await patientThreadMessages("pat_blake")).length, 0);

  // Consent is stored on the fictional patient record and unblocks the send.
  await setPatientConsent("pat_blake", true);
  const stored = await getPatientById("pat_blake");
  assert.equal(stored.sms_consent, true);
  const allowed = await sendPatientMessage({ patientId: "pat_blake", template: "billing" });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.message.body, BILLING);
});

test("demo user can send both templates, see delivery state, and see the scheduling C reply and billing reply", async () => {
  await resetRuntimeForTests();
  await ensureRuntime();

  const scheduling = await sendPatientMessage({
    patientId: "pat_thompson",
    template: "scheduling",
  });
  assert.equal(scheduling.ok, true);
  assert.equal(scheduling.simulated, true);
  assert.equal(scheduling.message.body, SCHEDULING);
  assert.equal(scheduling.message.status, "queued");

  const billing = await sendPatientMessage({
    patientId: "pat_morgan",
    template: "billing",
  });
  assert.equal(billing.ok, true);
  assert.equal(billing.message.body, BILLING);

  await sleep(1250);
  const thompsonMessages = await patientThreadMessages("pat_thompson");
  assert.equal(thompsonMessages.length, 2);
  const thompsonOut = thompsonMessages.find((message) => message.direction === "outbound");
  const thompsonIn = thompsonMessages.find((message) => message.direction === "inbound");
  assert.equal(thompsonOut.status, "delivered");
  assert.equal(thompsonOut.body, SCHEDULING);
  assert.equal(thompsonIn.body, "C");
  assert.equal(thompsonIn.status, "received");

  const morganMessages = await patientThreadMessages("pat_morgan");
  assert.equal(morganMessages.length, 2);
  assert.equal(morganMessages.find((message) => message.direction === "inbound").body, "OK");
});

test("inbound STOP webhook opts out the number and later sends fail with a clear reason", async () => {
  await resetRuntimeForTests();
  await ensureRuntime();

  const stopEvent = {
    data: {
      id: `evt-patient-stop-${Date.now()}`,
      event_type: "message.received",
      payload: {
        id: "prov_patient_stop_1",
        from: { phone_number: "+14155550185" },
        to: [{ phone_number: "+14155550194" }],
        text: "STOP",
      },
    },
  };
  const first = await handleMessagingWebhook(stopEvent);
  const duplicate = await handleMessagingWebhook(stopEvent);
  assert.equal(first.ok, true);
  assert.equal(first.optedOut, true);
  assert.equal(duplicate.duplicate, true);

  const patient = await getPatientById("pat_morgan");
  assert.equal(patient.opted_out, true);
  assert.ok(patient.opted_out_at, "opt-out timestamp is stored");

  const afterStop = await sendPatientMessage({
    patientId: "pat_morgan",
    template: "scheduling",
  });
  assert.equal(afterStop.ok, false);
  assert.equal(afterStop.code, "opted_out");
  assert.match(afterStop.error, /STOP/);
  assert.match(afterStop.error, /opted out/i);

  const messages = await patientThreadMessages("pat_morgan");
  assert.equal(messages.filter((message) => message.direction === "outbound").length, 0);
  assert.equal(messages.filter((message) => message.direction === "inbound").length, 1);

  // Clinician sends to an opted-out patient number are blocked too.
  const clinicianAttempt = await sendClinicianMessage({
    clinicianId: "clin_dana",
    patientNumber: "+14155550185",
    patientLabel: "Casey Morgan",
    body: "Sample message to opted-out number",
  });
  assert.equal(clinicianAttempt.ok, false);
  assert.equal(clinicianAttempt.code, "opted_out");
  assert.match(clinicianAttempt.error, /STOP/);
});

test("inbound C reply is stored on the patient thread and shown as a confirm", async () => {
  await resetRuntimeForTests();
  await ensureRuntime();

  const result = await handleMessagingWebhook({
    data: {
      id: `evt-patient-c-${Date.now()}`,
      event_type: "message.received",
      payload: {
        id: "prov_patient_c_1",
        from: { phone_number: "+14155550184" },
        to: [{ phone_number: "+14155550194" }],
        text: "C",
      },
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.confirmed, true);
  const messages = await patientThreadMessages("pat_thompson");
  assert.equal(messages.length, 1);
  assert.equal(messages[0].direction, "inbound");
  assert.equal(messages[0].body, "C");
  assert.equal(messages[0].status, "received");
});

test("patient messages route lists patients and templates, sends, refuses missing consent, and records STOP", async () => {
  await resetRuntimeForTests();
  await ensureRuntime();
  const cookie = await signedInCookie({
    username: "patient.messages.admin",
    role: "admin",
    staffId: "agt_maya",
  });

  const listResponse = await patientMessagesGET(
    getRequest("http://localhost/api/patient-messages", cookie),
  );
  assert.equal(listResponse.status, 200);
  const list = await listResponse.json();
  assert.equal(list.patients.length, 3);
  assert.deepEqual(Object.keys(list.templates).sort(), ["billing", "scheduling"]);
  assert.ok(list.patients.some((patient) => patient.label && patient.phone_number.startsWith("+1415555")));

  const sendResponse = await patientMessagesPOST(
    postRequest("http://localhost/api/patient-messages", {
      action: "send",
      patientId: "pat_thompson",
      template: "scheduling",
    }, cookie),
  );
  const sent = await sendResponse.json();
  assert.equal(sent.ok, true);
  assert.equal(sent.message.body, SCHEDULING);

  const refusedResponse = await patientMessagesPOST(
    postRequest("http://localhost/api/patient-messages", {
      action: "send",
      patientId: "pat_blake",
      template: "billing",
    }, cookie),
  );
  const refused = await refusedResponse.json();
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "missing_consent");

  const stopResponse = await patientMessagesPOST(
    postRequest("http://localhost/api/patient-messages", {
      action: "simulate-reply",
      patientId: "pat_thompson",
      text: "STOP",
    }, cookie),
  );
  const stopped = await stopResponse.json();
  assert.equal(stopped.ok, true);
  assert.equal(stopped.optedOut, true);

  const blockedResponse = await patientMessagesPOST(
    postRequest("http://localhost/api/patient-messages", {
      action: "send",
      patientId: "pat_thompson",
      template: "billing",
    }, cookie),
  );
  const blocked = await blockedResponse.json();
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, "opted_out");
  assert.match(blocked.error, /STOP/);

  const threadResponse = await patientMessagesPOST(
    postRequest("http://localhost/api/patient-messages", {
      action: "list-thread",
      patientId: "pat_thompson",
    }, cookie),
  );
  const thread = await threadResponse.json();
  assert.ok(thread.thread);
  assert.ok(thread.messages.some((message) => message.direction === "inbound" && message.body === "STOP"));
});

test("patient message logs redact message bodies, template text, phone numbers, and patient labels", async () => {
  const entry = logger.info("patient_message_sent", {
    patientId: "pat_thompson",
    template: "scheduling",
    body: SCHEDULING,
    text: BILLING,
    message: SCHEDULING,
    phone: "+14155550184",
    phone_number: "+14155550184",
    patientLabel: "Avery Thompson",
    patient_label: "Avery Thompson",
    template_body: SCHEDULING,
    status: "queued",
  });
  const serialized = JSON.stringify(entry);
  for (const sample of [
    "visit scheduled",
    "billing notice",
    "+14155550184",
    "Avery Thompson",
  ]) {
    assert.equal(serialized.includes(sample), false, `log leaked ${sample}`);
  }
  assert.equal(entry.patientId, "pat_thompson");
  assert.equal(entry.status, "queued");

  // Sending a live patient message does not log the template body or phone number.
  await resetRuntimeForTests();
  await ensureRuntime();
  const lines = [];
  const originalInfo = logger.info;
  const originalWarn = logger.warn;
  logger.info = (message, fields) => {
    const entryWritten = originalInfo.call(logger, message, fields);
    lines.push(JSON.stringify(entryWritten));
    return entryWritten;
  };
  logger.warn = (message, fields) => {
    const entryWritten = originalWarn.call(logger, message, fields);
    lines.push(JSON.stringify(entryWritten));
    return entryWritten;
  };
  try {
    await sendPatientMessage(
      { patientId: "pat_thompson", template: "scheduling" },
      {
        env: { TELNYX_API_KEY: "test-key", TELNYX_MESSAGING_PROFILE_ID: "profile_1" },
        fromNumber: "+14155550194",
        clientFactory: () => ({
          async sendMessage() {
            return { data: { id: "prov_patient_live_1" } };
          },
        }),
      },
    );
  } finally {
    logger.info = originalInfo;
    logger.warn = originalWarn;
  }
  const joined = lines.join("\n");
  assert.equal(joined.includes(SCHEDULING), false);
  assert.equal(joined.includes("visit scheduled"), false);
  assert.equal(joined.includes("+14155550184"), false);
  assert.equal(joined.includes("Avery Thompson"), false);
});

test("no WhatsApp or email patient channel is added to the app", async () => {
  const files = [];
  for (const dir of ["app", "components", "lib"]) {
    await walk(dir, files);
  }
  const forbidden = ["whats" + "app", "mail" + "to:"];
  const offenders = [];
  for (const file of files) {
    if (!/\.(js|jsx|mjs)$/.test(file)) continue;
    const text = (await readFile(file, "utf8")).toLowerCase();
    for (const needle of forbidden) {
      if (text.includes(needle)) offenders.push(`${file}: ${needle}`);
    }
  }
  assert.deepEqual(offenders, []);
});

test("live patient message sends the template text and keeps opt-out state working", async () => {
  await resetRuntimeForTests();
  await ensureRuntime();
  const calls = [];
  const result = await sendPatientMessage(
    { patientId: "pat_thompson", template: "billing" },
    {
      env: { TELNYX_API_KEY: "test-key", TELNYX_MESSAGING_PROFILE_ID: "profile_1" },
      fromNumber: "+14155550194",
      clientFactory: () => ({
        async sendMessage(payload) {
          calls.push(payload);
          return { data: { id: "prov_patient_live_2" } };
        },
      }),
    },
  );
  assert.equal(result.ok, true);
  assert.equal(result.simulated, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].text, BILLING);
  assert.equal(calls[0].to, "+14155550184");
  assert.equal(calls[0].from, "+14155550194");
  assert.equal(calls[0].messaging_profile_id, "profile_1");

  const missingConfig = await sendPatientMessage(
    { patientId: "pat_thompson", template: "scheduling" },
    {
      env: { TELNYX_API_KEY: "test-key" },
      fromNumber: "",
      clientFactory: () => {
        throw new Error("must not send live without from number or messaging profile");
      },
    },
  );
  assert.equal(missingConfig.ok, true);
  assert.equal(missingConfig.simulated, true);
  assert.match(missingConfig.warning, /TELNYX_MESSAGING_PROFILE_ID|from number/);

  const reply = await receivePatientReply({ patientId: "pat_thompson", text: "STOP" });
  assert.equal(reply.optedOut, true);
  const patients = await listPatients();
  assert.equal(patients.find((patient) => patient.id === "pat_thompson").opted_out, true);
});
