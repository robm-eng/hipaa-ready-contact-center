import { sql } from "./db.mjs";
import { telnyxConfig } from "./mode.mjs";
import { createTelnyxClient } from "./telnyx-client.mjs";
import { logger } from "./logger.mjs";
import { publish } from "./events.mjs";
import { isFictional555Number } from "./number-inventory.mjs";
import {
  CLINICIAN_DEMO_REPLY,
  createThread,
  findOrCreateClinicianThread,
  findThreadByContact,
  insertMessage,
  setMessageStatus,
  updateMessageStatusByProviderId,
} from "./message-engine.mjs";
import {
  DEMO_PATIENT_LINE,
  PATIENT_DEMO_REPLIES,
  findOrCreatePatientThread,
  getPatientById,
  getPatientByPhone,
  getTemplate,
  recordInboundPatientReply,
} from "./patient-messaging.mjs";
import { ensureApp } from "./center/app.mjs";
import { setDemoTimer } from "./demo-timers.mjs";

function normalizeAddress(value) {
  if (!value) return null;
  if (typeof value === "string") return value.trim() || null;
  if (Array.isArray(value)) return normalizeAddress(value[0]);
  if (typeof value === "object") return normalizeAddress(value.phone_number ?? value.number ?? null);
  return null;
}

export async function sendClinicianMessage(input = {}, options = {}) {
  const app = await ensureApp();
  const snapshot = (await app.ask("state", { viewer: { role: "admin" } })).snapshot;
  const clinician = snapshot.agents.find(
    (agent) => agent.id === input.clinicianId && agent.kind === "clinician",
  );
  if (!clinician) throw Object.assign(new Error("Unknown clinician"), { status: 404 });

  const env = options.env ?? process.env;
  const config = telnyxConfig(env);
  const settings = snapshot.settings;
  const to = String(input.patientNumber || input.to || input.contactNumber || "").trim();
  if (!/^\+[1-9]\d{7,14}$/.test(to)) {
    throw Object.assign(new Error("Patient number must be an E.164 U.S. number."), { status: 400 });
  }
  if (!config.live && !isFictional555Number(to)) {
    throw Object.assign(new Error("Demo mode uses fictional 555 numbers only."), { status: 400 });
  }
  const optedOutPatient = await getPatientByPhone(to);
  if (optedOutPatient?.opted_out) {
    logger.info("clinician_message_refused", { clinicianId: clinician.id, reason: "opted_out" });
    return {
      ok: false,
      code: "opted_out",
      error:
        "This number replied STOP and is opted out. Sending is blocked until the patient opts back in.",
    };
  }
  const body = String(input.body ?? input.text ?? input.message ?? "").trim();
  if (!body) throw Object.assign(new Error("Message text is required"), { status: 400 });
  if (body.length > 480) throw Object.assign(new Error("Message text is too long"), { status: 400 });

  const rawFrom =
    options.fromNumber !== undefined
      ? options.fromNumber
      : clinician.assigned_number || settings.fromNumber || config.fromNumber || "";
  const from = String(rawFrom).trim();
  const profile = config.messagingProfileId;
  const thread = await findOrCreateClinicianThread({
    clinicianId: clinician.id,
    clinicianName: clinician.display_name,
    fromNumber: from || null,
    contactNumber: to,
    contactName: input.contactName || input.patientLabel || null,
  });

  let warning = null;
  const liveMessagingReady = config.live && Boolean(from || profile);
  if (config.live && !liveMessagingReady) {
    warning =
      "TELNYX_API_KEY is set, but neither a from number nor TELNYX_MESSAGING_PROFILE_ID is configured. Staying in demo behavior; the message is simulated.";
  }

  if (liveMessagingReady) {
    try {
      const payload = { to, text: body };
      if (from) payload.from = from;
      if (profile) payload.messaging_profile_id = profile;
      const client = options.clientFactory ? options.clientFactory() : createTelnyxClient({ env });
      const response = await client.sendMessage(payload);
      const providerId = response?.data?.id || response?.data?.message_id || null;
      const message = await insertMessage({
        threadId: thread.id,
        direction: "outbound",
        body,
        status: "queued",
        category: "clinician",
        providerMessageId: providerId,
      });
      logger.info("clinician_message_sent", { threadId: thread.id, status: "queued", simulated: false });
      publish({ type: "message", threadId: thread.id });
      return { ok: true, simulated: false, thread, message, warning };
    } catch (error) {
      const message = await insertMessage({
        threadId: thread.id,
        direction: "outbound",
        body,
        status: "failed",
        category: "clinician",
      });
      logger.warn("clinician_message_failed", { status: error.status ?? 0 });
      return {
        ok: false,
        simulated: false,
        thread,
        message,
        error: error.details || "Message could not be sent in live mode.",
        warning,
      };
    }
  }

  const message = await insertMessage({
    threadId: thread.id,
    direction: "outbound",
    body,
    status: "queued",
    category: "clinician",
  });
  scheduleDemoMessageFlow(thread.id, message.id);
  logger.info("clinician_message_sent", { threadId: thread.id, status: "queued", simulated: true });
  publish({ type: "message", threadId: thread.id });
  return { ok: true, simulated: true, thread, message, warning };
}

function scheduleDemoMessageFlow(threadId, messageId) {
  const delivered = setTimeout(() => {
    Promise.resolve()
      .then(async () => {
        await setMessageStatus(messageId, "delivered");
        publish({ type: "message", threadId, eventType: "message.delivered" });
      })
      .catch((error) => logger.error("demo_message_step_failed", { message: error.message }));
  }, 400);
  setDemoTimer(`msg:${messageId}:delivered`, delivered);

  const reply = setTimeout(() => {
    Promise.resolve()
      .then(async () => {
        await insertMessage({
          threadId,
          direction: "inbound",
          body: CLINICIAN_DEMO_REPLY,
          status: "received",
          category: "clinician",
        });
        publish({ type: "message", threadId, eventType: "message.received" });
      })
      .catch((error) => logger.error("demo_message_reply_failed", { message: error.message }));
  }, 900);
  setDemoTimer(`msg:${messageId}:reply`, reply);
}

export async function sendPatientMessage(input = {}, options = {}) {
  const app = await ensureApp();
  const env = options.env ?? process.env;
  const config = telnyxConfig(env);
  const settings = (await app.ask("state", { viewer: { role: "admin" } })).snapshot
    .settings;

  const template = getTemplate(input.template ?? input.templateKey);
  if (!template) {
    throw Object.assign(
      new Error("Unknown patient message template. Only scheduling and billing are allowed."),
      { status: 400 },
    );
  }

  let patient = input.patientId ? await getPatientById(input.patientId) : null;
  if (!patient && input.patientNumber) {
    patient = await getPatientByPhone(String(input.patientNumber).trim());
  }
  if (!patient) {
    throw Object.assign(new Error("Patient record not found"), { status: 404 });
  }

  const to = String(patient.phone_number ?? "").trim();
  if (!/^\+[1-9]\d{7,14}$/.test(to)) {
    throw Object.assign(new Error("Patient number must be an E.164 U.S. number."), { status: 400 });
  }
  if (!config.live && !isFictional555Number(to)) {
    throw Object.assign(new Error("Demo mode uses fictional 555 numbers only."), { status: 400 });
  }

  if (!patient.sms_consent) {
    logger.info("patient_message_refused", {
      patientId: patient.id,
      template: template.key,
      reason: "missing_consent",
    });
    return {
      ok: false,
      code: "missing_consent",
      error: `SMS consent is missing for ${patient.label}. Nothing was sent.`,
      patient,
      template: template.key,
    };
  }
  if (patient.opted_out) {
    logger.info("patient_message_refused", {
      patientId: patient.id,
      template: template.key,
      reason: "opted_out",
    });
    return {
      ok: false,
      code: "opted_out",
      error:
        "This number replied STOP and is opted out. Sending is blocked until the patient opts back in.",
      patient,
      template: template.key,
    };
  }

  const templateBody = template.body;
  const rawFrom =
    options.fromNumber !== undefined
      ? options.fromNumber
      : settings.fromNumber || config.fromNumber || "";
  const from = String(rawFrom).trim();
  const profile = config.messagingProfileId;
  const thread = await findOrCreatePatientThread(
    patient,
    from || (config.live ? null : DEMO_PATIENT_LINE),
  );

  let warning = null;
  const liveMessagingReady = config.live && Boolean(from || profile);
  if (config.live && !liveMessagingReady) {
    warning =
      "TELNYX_API_KEY is set, but neither a from number nor TELNYX_MESSAGING_PROFILE_ID is configured. Staying in demo behavior; the message is simulated.";
  }
  const category = `patient_${template.key}`;

  if (liveMessagingReady) {
    try {
      const payload = { to, text: templateBody };
      if (from) payload.from = from;
      if (profile) payload.messaging_profile_id = profile;
      const client = options.clientFactory ? options.clientFactory() : createTelnyxClient({ env });
      const response = await client.sendMessage(payload);
      const providerId = response?.data?.id || response?.data?.message_id || null;
      const message = await insertMessage({
        threadId: thread.id,
        direction: "outbound",
        body: templateBody,
        status: "queued",
        category,
        providerMessageId: providerId,
      });
      logger.info("patient_message_sent", {
        patientId: patient.id,
        template: template.key,
        status: "queued",
        simulated: false,
      });
      publish({ type: "message", threadId: thread.id });
      return {
        ok: true,
        simulated: false,
        thread,
        message,
        patient,
        template: template.key,
        warning,
      };
    } catch (error) {
      const message = await insertMessage({
        threadId: thread.id,
        direction: "outbound",
        body: templateBody,
        status: "failed",
        category,
      });
      logger.warn("patient_message_failed", {
        patientId: patient.id,
        template: template.key,
        status: error.status ?? 0,
      });
      return {
        ok: false,
        simulated: false,
        thread,
        message,
        patient,
        template: template.key,
        error: error.details || "Message could not be sent in live mode.",
        warning,
      };
    }
  }

  const message = await insertMessage({
    threadId: thread.id,
    direction: "outbound",
    body: templateBody,
    status: "queued",
    category,
  });
  scheduleDemoPatientFlow(thread.id, message.id, template.key);
  logger.info("patient_message_sent", {
    patientId: patient.id,
    template: template.key,
    status: "queued",
    simulated: true,
  });
  publish({ type: "message", threadId: thread.id });
  return {
    ok: true,
    simulated: true,
    thread,
    message,
    patient,
    template: template.key,
    warning,
  };
}

function scheduleDemoPatientFlow(threadId, messageId, templateKey) {
  const delivered = setTimeout(() => {
    Promise.resolve()
      .then(async () => {
        await setMessageStatus(messageId, "delivered");
        publish({ type: "message", threadId, eventType: "message.delivered" });
      })
      .catch((error) => logger.error("demo_patient_message_step_failed", { message: error.message }));
  }, 400);
  setDemoTimer(`patient-msg:${messageId}:delivered`, delivered);

  const reply = setTimeout(() => {
    Promise.resolve()
      .then(async () => {
        await insertMessage({
          threadId,
          direction: "inbound",
          body: PATIENT_DEMO_REPLIES[templateKey] ?? "OK",
          status: "received",
          category: "patient",
        });
        publish({ type: "message", threadId, eventType: "message.received" });
      })
      .catch((error) => logger.error("demo_patient_reply_failed", { message: error.message }));
  }, 900);
  setDemoTimer(`patient-msg:${messageId}:reply`, reply);
}

export async function receivePatientReply(input = {}) {
  await ensureApp();
  const patient = await getPatientById(input.patientId);
  if (!patient) throw Object.assign(new Error("Patient record not found"), { status: 404 });
  const text = String(input.text ?? "").trim();
  if (!text) throw Object.assign(new Error("Reply text is required"), { status: 400 });
  if (text.length > 480) throw Object.assign(new Error("Reply text is too long"), { status: 400 });
  const result = await recordInboundPatientReply({ patient, text });
  publish({ type: "message", threadId: result.thread.id, eventType: "message.received" });
  if (result.optedOut) {
    logger.info("patient_opted_out", { patientId: patient.id });
  }
  publish({ type: "state", reason: "patient_reply" });
  return {
    ok: true,
    thread: result.thread,
    message: result.message,
    patient: result.patient,
    optedOut: result.optedOut,
    confirmed: result.confirmed,
  };
}

const HANDLED_MESSAGING_EVENTS = new Set([
  "message.received",
  "message.sent",
  "message.delivered",
  "message.failed",
  "message.finalized",
]);

export async function handleMessagingWebhook(event, options = {}) {
  const eventId = event?.data?.id;
  const eventType = event?.data?.event_type;
  const payload = event?.data?.payload ?? {};
  if (!eventId || !eventType) return { ok: false, status: 400, error: "invalid_event" };
  if (!HANDLED_MESSAGING_EVENTS.has(eventType)) return { ok: true, ignored: eventType };
  await ensureApp();

  const existing = await sql(
    "select event_id, status from webhook_events where event_id = $1",
    [eventId],
  );
  if (existing.length > 0) {
    if (existing[0].status === "done" || existing[0].status === "processed") {
      return { ok: true, duplicate: true };
    }
    await sql(
      "update webhook_events set status = 'pending', event_type = $2, attempts = attempts + 1, error_text = null where event_id = $1",
      [eventId, eventType],
    );
  } else {
    await sql(
      `insert into webhook_events (event_id, source, event_type, status, attempts)
       values ($1, 'messaging', $2, 'pending', 1)`,
      [eventId, eventType],
    );
  }

  try {
    if (typeof options?.hooks?.afterStore === "function") {
      await options.hooks.afterStore(event);
    }
    logger.info("messaging_webhook", { eventType, eventId });

    const fromNumber = normalizeAddress(payload.from);
    const toNumber = normalizeAddress(payload.to);
    const text = String(payload.text ?? payload.body ?? "").trim();
    const providerId = payload.id || payload.message_id || null;
    let result = { ok: true };

    if (eventType === "message.received") {
      const patient = fromNumber ? await getPatientByPhone(fromNumber) : null;
      if (patient) {
        const inbound = await recordInboundPatientReply({
          patient,
          text,
          providerId,
          fromNumber: toNumber,
        });
        if (inbound.optedOut) logger.info("patient_opted_out", { patientId: patient.id });
        publish({ type: "message", threadId: inbound.thread.id, eventType });
        result = {
          ok: true,
          threadId: inbound.thread.id,
          messageId: inbound.message.id,
          optedOut: inbound.optedOut,
          confirmed: inbound.confirmed,
        };
      } else {
        let thread = fromNumber ? await findThreadByContact(fromNumber) : null;
        if (!thread) {
          thread = await createThread({
            kind: "clinician",
            title: fromNumber ? `Inbound SMS ${fromNumber}` : "Inbound SMS",
            contactNumber: fromNumber,
            fromNumber: toNumber,
          });
        }
        const message = await insertMessage({
          threadId: thread.id,
          direction: "inbound",
          body: text || "(empty message)",
          status: "received",
          category: thread.kind,
          providerMessageId: providerId,
        });
        publish({ type: "message", threadId: thread.id, eventType });
        result = { ok: true, threadId: thread.id, messageId: message.id };
      }
    } else if (providerId) {
      const firstTo = Array.isArray(payload.to) ? payload.to[0] : payload.to;
      const finalizedStatus = String(firstTo?.status || payload.status || "").toLowerCase();
      const status =
        eventType === "message.failed"
          ? "failed"
          : eventType === "message.delivered"
            ? "delivered"
            : eventType === "message.sent"
              ? "sent"
              : eventType === "message.finalized"
                ? finalizedStatus === "failed" || finalizedStatus === "undelivered"
                  ? "failed"
                  : "delivered"
                : null;
      if (status) {
        const updated = await updateMessageStatusByProviderId(providerId, status);
        if (updated) publish({ type: "message", threadId: updated.thread_id, eventType });
      }
    }

    await sql(
      "update webhook_events set status = 'done', processed_at = $2, error_text = null, payload = null where event_id = $1",
      [eventId, new Date().toISOString()],
    );
    return result;
  } catch (error) {
    await sql(
      "update webhook_events set status = 'failed', error_text = $2, payload = $3 where event_id = $1",
      [
        eventId,
        String(error?.message || "processing_failed").slice(0, 240),
        // Event text is kept only on failed rows for debugging.
        JSON.stringify(payload),
      ],
    );
    logger.error("messaging_webhook_failed", { eventType, eventId, message: error?.message || "failed" });
    return { ok: false, status: 500, error: "webhook_processing_failed" };
  }
}
