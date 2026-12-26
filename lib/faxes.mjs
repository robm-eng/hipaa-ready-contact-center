import { sql } from "./db.mjs";
import { sampleFaxDocument } from "./seed-data.mjs";
import { encryptMedia, decryptMedia } from "./fax-crypto.mjs";
import { newId } from "./ids.mjs";
import {
  sendOutboundFax as sendEngineFax,
  updateOutboundFaxStatus,
} from "./fax-engine.mjs";
import { telnyxConfig } from "./mode.mjs";
import { createTelnyxClient } from "./telnyx-client.mjs";
import { logger } from "./logger.mjs";
import { publish } from "./events.mjs";
import { ensureApp } from "./center/app.mjs";
import { listFaxes, invalidateFaxesCache, setFaxes } from "./fax-store.mjs";
import { setDemoTimer } from "./demo-timers.mjs";

export async function sendOutboundFax(input = {}) {
  await ensureApp();
  const result = await sendEngineFax({ ...input, env: process.env });
  invalidateFaxesCache();
  if (result?.fax && result.simulated) {
    scheduleDemoFaxOutcome(result.fax.fax_id, input.simulateOutcome === "failed" ? "failed" : "delivered");
  }
  publish({ type: "state", reason: "fax_outbound" });
  const faxes = await listFaxes();
  setFaxes(faxes);
  return { ...result, faxes };
}

function scheduleDemoFaxOutcome(faxId, outcome) {
  const timer = setTimeout(() => {
    Promise.resolve()
      .then(async () => {
        if (outcome === "failed") {
          await updateOutboundFaxStatus(faxId, "failed", { failureReason: "demo_receiver_busy" });
        } else {
          await updateOutboundFaxStatus(faxId, "delivered");
        }
        invalidateFaxesCache();
        publish({
          type: "fax",
          eventType: outcome === "failed" ? "fax.failed" : "fax.delivered",
        });
        publish({ type: "state", reason: "fax_outcome" });
      })
      .catch((error) => logger.error("demo_fax_step_failed", { message: error.message }));
  }, 900);
  setDemoTimer(`fax:${faxId}`, timer);
}

const HANDLED_FAX_EVENTS = new Set([
  "fax.queued",
  "fax.delivered",
  "fax.failed",
  "fax.received",
]);

export async function handleFaxWebhook(event, { fetchMedia = true, hooks } = {}) {
  const eventId = event?.data?.id;
  const eventType = event?.data?.event_type;
  const payload = event?.data?.payload ?? {};
  if (!eventId || !eventType) return { ok: false, status: 400, error: "invalid_event" };
  if (!HANDLED_FAX_EVENTS.has(eventType)) return { ok: true, ignored: eventType };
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
       values ($1, 'fax', $2, 'pending', 1)`,
      [eventId, eventType],
    );
  }

  try {
    if (typeof hooks?.afterStore === "function") await hooks.afterStore(event);
    const faxId = payload.fax_id || newId("fax");
    logger.info("fax_webhook", { eventType, eventId });

    if (eventType === "fax.queued") {
      await upsertFax({
        faxId,
        status: "queued",
        from: payload.from,
        to: payload.to,
        pageCount: payload.page_count ?? null,
      });
    } else if (eventType === "fax.delivered") {
      await upsertFax({
        faxId,
        status: "delivered",
        from: payload.from,
        to: payload.to,
        pageCount: payload.page_count ?? null,
      });
    } else if (eventType === "fax.failed") {
      await upsertFax({
        faxId,
        status: "failed",
        from: payload.from,
        to: payload.to,
        failureReason: payload.failure_reason ?? "failed",
      });
    } else if (eventType === "fax.received") {
      let media = null;
      if (fetchMedia && telnyxConfig().live) {
        media = await retrieveFaxMedia(payload);
      } else {
        media = {
          bytes: Buffer.from(
            sampleFaxDocument({
              fax_id: faxId,
              sender_label: "Inbound referral sender",
              page_count: payload.page_count ?? 1,
              summary: "Referral fax received through the Programmable Fax webhook. Sample or retrieved media is stored encrypted.",
            }),
            "utf8",
          ),
          contentType: "text/plain",
        };
      }
      const encrypted = media ? await encryptMedia(media.bytes) : {};
      await upsertFax({
        faxId,
        status: "received",
        from: payload.from,
        to: payload.to,
        pageCount: payload.page_count ?? null,
        encrypted,
        contentType: media?.contentType ?? null,
      });
    }

    invalidateFaxesCache();
    await sql(
      "update webhook_events set status = 'done', processed_at = $2, error_text = null, payload = null where event_id = $1",
      [eventId, new Date().toISOString()],
    );
    publish({ type: "fax", eventType });
    return { ok: true };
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
    logger.error("fax_webhook_failed", { eventType, eventId, message: error?.message || "failed" });
    return { ok: false, status: 500, error: "webhook_processing_failed" };
  }
}

async function retrieveFaxMedia(payload) {
  const client = createTelnyxClient();
  let mediaUrl = payload.media_url || payload.original_media_url || null;
  if (!mediaUrl && payload.fax_id) {
    const fax = await client.getFax(payload.fax_id);
    mediaUrl = fax?.data?.media_url || fax?.data?.download_url || null;
  }
  if (!mediaUrl) return null;
  return client.downloadMedia(mediaUrl);
}

async function upsertFax({ faxId, status, from, to, pageCount, failureReason, encrypted, contentType }) {
  const existing = await sql("select id from referral_faxes where fax_id = $1", [faxId]);
  if (existing[0]) {
    await sql(
      `update referral_faxes set
         status = $2,
         from_number = coalesce($3, from_number),
         to_number = coalesce($4, to_number),
         page_count = coalesce($5, page_count),
         failure_reason = coalesce($6, failure_reason),
         media_ciphertext = coalesce($7, media_ciphertext),
         media_iv = coalesce($8, media_iv),
         media_tag = coalesce($9, media_tag),
         media_content_type = coalesce($10, media_content_type),
         email_transit = false,
         updated_at = $11
       where fax_id = $1`,
      [
        faxId,
        status,
        from ?? null,
        to ?? null,
        pageCount ?? null,
        failureReason ?? null,
        encrypted?.media_ciphertext ?? null,
        encrypted?.media_iv ?? null,
        encrypted?.media_tag ?? null,
        contentType ?? null,
        new Date().toISOString(),
      ],
    );
    return;
  }
  await sql(
    `insert into referral_faxes (
       id, fax_id, status, direction, from_number, to_number, page_count, failure_reason,
       review_status, media_ciphertext, media_iv, media_tag, media_content_type, email_transit
     ) values ($1,$2,$3,'inbound',$4,$5,$6,$7,'unreviewed',$8,$9,$10,$11,false)`,
    [
      newId("faxrow"),
      faxId,
      status,
      from ?? null,
      to ?? null,
      pageCount ?? null,
      failureReason ?? null,
      encrypted?.media_ciphertext ?? null,
      encrypted?.media_iv ?? null,
      encrypted?.media_tag ?? null,
      contentType ?? null,
    ],
  );
}

export async function reviewFax(id, patch) {
  await ensureApp();
  await sql(
    `update referral_faxes
     set review_status = coalesce($2, review_status),
         assigned_to = coalesce($3, assigned_to),
         updated_at = $4
     where id = $1`,
    [id, patch.review_status ?? null, patch.assigned_to ?? null, new Date().toISOString()],
  );
  invalidateFaxesCache();
  publish({ type: "fax", reason: "review" });
  const faxes = await listFaxes();
  setFaxes(faxes);
  return faxes;
}

export async function readFaxMedia(id) {
  const rows = await sql("select * from referral_faxes where id = $1", [id]);
  const row = rows[0];
  if (!row) return null;
  const bytes = await decryptMedia(row);
  return { row, bytes };
}

export async function injectDemoFax() {
  await ensureApp();
  const faxId = `fax_demo_${Date.now()}`;
  await handleFaxWebhook(
    {
      data: {
        id: newId("evt"),
        event_type: "fax.received",
        payload: {
          fax_id: faxId,
          from: "+14155550174",
          to: "+14155550190",
          page_count: 2,
          direction: "inbound",
        },
      },
    },
    { fetchMedia: false },
  );
  const faxes = await listFaxes();
  setFaxes(faxes);
  return faxes;
}
