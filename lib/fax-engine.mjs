import { telnyxConfig } from "./mode.mjs";
import { defaultEnv } from "./env-default.mjs";
import { createTelnyxClient } from "./telnyx-client.mjs";
import { sql } from "./db.mjs";
import { newId } from "./ids.mjs";
import { logger } from "./logger.mjs";

export const SAMPLE_OUTBOUND_LABELS = [
  "Sample referral packet",
  "Signed order — fictional sample",
  "Discharge summary — sample",
];

// Demo data uses the reserved 555 fictional range. Accept the 555 exchange
// (415-555-01xx style) or a 555 area code.
export function isFictional555Number(value) {
  const digits = String(value ?? "").trim();
  return /^\+1(?:555\d{7}|\d{3}555\d{4})$/.test(digits);
}

function faxError(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

function webhookUrl(env) {
  const base = env.APP_PUBLIC_URL?.trim();
  if (!base) return null;
  return `${base.replace(/\/$/, "")}/api/telnyx/fax/webhook`;
}

export function validateOutboundFax({ to, live = false }) {
  const destination = String(to ?? "").trim();
  if (!/^\+[1-9]\d{7,14}$/.test(destination)) {
    throw faxError("Destination must be an E.164 fax number, for example +14155550175.");
  }
  if (!live && !isFictional555Number(destination)) {
    throw faxError("Demo mode uses fictional 555 numbers only.");
  }
  return destination;
}

export function normalizeDocumentLabel(label) {
  const value = String(label ?? "").trim().replace(/\s+/g, " ");
  return (value || "Sample referral document").slice(0, 80);
}

export async function createOutboundFaxRow({
  faxId,
  to,
  fromNumber,
  documentLabel,
  status = "queued",
  failureReason = null,
  pageCount = 1,
}) {
  const rows = await sql(
    `insert into referral_faxes (
       id, fax_id, status, direction, from_number, to_number, page_count, failure_reason,
       document_label, review_status, email_transit
     ) values ($1,$2,$3,'outbound',$4,$5,$6,$7,$8,'outbound',false)
     returning id, fax_id, status, direction, from_number, to_number, page_count, failure_reason,
               document_label, review_status, media_content_type, email_transit, received_at, updated_at,
               (media_ciphertext is not null) as has_media`,
    [
      newId("faxrow"),
      faxId,
      status,
      fromNumber ?? null,
      to,
      pageCount,
      failureReason,
      documentLabel,
    ],
  );
  return rows[0];
}

export async function updateOutboundFaxStatus(faxId, status, { failureReason = null } = {}) {
  const rows = await sql(
    `update referral_faxes
     set status = $2,
         failure_reason = coalesce($3, failure_reason),
         email_transit = false,
         updated_at = $4
     where fax_id = $1
     returning id, fax_id, status, direction, from_number, to_number, page_count, failure_reason,
               document_label, review_status, media_content_type, email_transit, received_at, updated_at,
               (media_ciphertext is not null) as has_media`,
    [faxId, status, failureReason, new Date().toISOString()],
  );
  return rows[0] ?? null;
}

export async function sendOutboundFax({
  to,
  documentLabel,
  fromNumber = "",
  mediaUrl = "",
  env = defaultEnv(),
  clientFactory = null,
} = {}) {
  const config = telnyxConfig(env);
  const label = normalizeDocumentLabel(documentLabel);
  const destination = validateOutboundFax({ to, live: config.live });

  if (config.live) {
    if (!config.faxApplicationId) {
      return {
        ok: false,
        warning:
          "TELNYX_FAX_APPLICATION_ID is not set. Live outbound fax needs a Programmable Fax application id. Nothing was sent.",
      };
    }
    const from = String(fromNumber || config.fromNumber || "").trim();
    if (!from) {
      return {
        ok: false,
        warning:
          "TELNYX_FROM_NUMBER is not set. Live outbound fax needs a Telnyx fax-enabled from number. Nothing was sent.",
      };
    }
    if (!mediaUrl) {
      return {
        ok: false,
        warning:
          "Live outbound fax needs a public HTTPS document URL (mediaUrl). Nothing was sent.",
      };
    }
    const client = clientFactory ? clientFactory() : createTelnyxClient({ env });
    const body = {
      connection_id: config.faxApplicationId,
      from,
      to: destination,
      media_url: mediaUrl,
    };
    const hook = webhookUrl(env);
    if (hook) {
      body.webhook_url = hook;
      body.webhook_url_method = "POST";
    }
    const pendingId = newId("fax");
    try {
      const response = await client.sendFax(body);
      const providerId = response?.data?.fax_id || response?.data?.id || pendingId;
      const row = await createOutboundFaxRow({
        faxId: providerId,
        to: destination,
        fromNumber: from,
        documentLabel: label,
        status: "queued",
      });
      logger.info("outbound_fax_queued", { faxId: providerId });
      return { ok: true, simulated: false, fax: row, faxId: providerId };
    } catch (error) {
      const failureReason = String(error?.details || error?.status || "send_failed").slice(0, 120);
      logger.warn("outbound_fax_failed", { status: error?.status ?? 0 });
      const row = await createOutboundFaxRow({
        faxId: pendingId,
        to: destination,
        fromNumber: from,
        documentLabel: label,
        status: "failed",
        failureReason,
      });
      return {
        ok: false,
        simulated: false,
        fax: row,
        faxId: pendingId,
        error: "Outbound fax could not be queued in live mode. Check the live fax setup and try again.",
      };
    }
  }

  const faxId = `fax_outbound_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const row = await createOutboundFaxRow({
    faxId,
    to: destination,
    fromNumber: fromNumber || "+14155550190",
    documentLabel: label,
    status: "queued",
  });
  logger.info("outbound_fax_demo_queued", { faxId });
  return { ok: true, simulated: true, fax: row, faxId };
}
