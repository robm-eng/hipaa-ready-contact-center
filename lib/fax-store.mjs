import { sql } from "./db.mjs";
import { SAMPLE_FAXES, sampleFaxDocument } from "./seed-data.mjs";
import { encryptMedia } from "./fax-crypto.mjs";

const store = globalThis;
store.ccFaxStore ??= { faxes: null };

export async function listFaxes() {
  const rows = await sql(
    `select id, fax_id, status, direction, from_number, to_number, page_count, failure_reason,
            document_label, assigned_to, review_status, media_content_type, email_transit,
            received_at, updated_at,
            (media_ciphertext is not null) as has_media
     from referral_faxes
     order by received_at desc`,
  );
  return rows;
}

// Hot read path: /api/state is polled by every open staff page. Keep the fax
// list in memory and refresh it only after a fax mutation so state polls do
// not queue SQLDB round trips behind live-call webhooks.
export async function cachedFaxes() {
  if (Array.isArray(store.ccFaxStore.faxes)) return store.ccFaxStore.faxes;
  store.ccFaxStore.faxes = await listFaxes();
  return store.ccFaxStore.faxes;
}

export function hasCachedFaxes() {
  return Array.isArray(store.ccFaxStore.faxes);
}

export function setFaxes(faxes) {
  store.ccFaxStore.faxes = faxes;
}

export function invalidateFaxesCache() {
  store.ccFaxStore.faxes = null;
}

export async function seedFaxes() {
  const existing = await sql("select id from referral_faxes limit 1").catch(() => []);
  if (existing.length === 0) {
    for (const fax of SAMPLE_FAXES) {
      const media =
        fax.status === "received"
          ? await encryptMedia(Buffer.from(sampleFaxDocument(fax), "utf8"))
          : { media_ciphertext: null, media_iv: null, media_tag: null };
      await sql(
        `insert into referral_faxes (
          id, fax_id, status, direction, from_number, to_number, page_count, failure_reason,
          assigned_to, review_status, media_ciphertext, media_iv, media_tag, media_content_type, email_transit
        ) values ($1,$2,$3,'inbound',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,false)`,
        [
          fax.id,
          fax.fax_id,
          fax.status,
          fax.from_number,
          fax.to_number,
          fax.page_count,
          fax.failure_reason ?? null,
          fax.assigned_to,
          fax.review_status,
          media.media_ciphertext,
          media.media_iv,
          media.media_tag,
          fax.status === "received" ? "text/plain" : null,
        ],
      );
    }
  }
  store.ccFaxStore.faxes = await listFaxes();
}
