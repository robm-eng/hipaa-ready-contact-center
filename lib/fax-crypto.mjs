import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { sql } from "./db.mjs";

async function mediaKey() {
  const existing = await sql("select value from app_keys where name = $1", ["fax_media_key"]);
  if (existing[0]?.value) return Buffer.from(existing[0].value, "base64");
  const value = randomBytes(32).toString("base64");
  await sql(
    "insert into app_keys (name, value) values ($1, $2) on conflict (name) do nothing",
    ["fax_media_key", value],
  );
  const stored = await sql("select value from app_keys where name = $1", ["fax_media_key"]);
  return Buffer.from(stored[0].value, "base64");
}

export async function encryptMedia(bytes) {
  const key = await mediaKey();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(bytes), cipher.final()]);
  return {
    media_ciphertext: ciphertext.toString("base64"),
    media_iv: iv.toString("base64"),
    media_tag: cipher.getAuthTag().toString("base64"),
  };
}

export async function decryptMedia(row) {
  if (!row?.media_ciphertext || !row?.media_iv || !row?.media_tag) return null;
  const key = await mediaKey();
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(row.media_iv, "base64"));
  decipher.setAuthTag(Buffer.from(row.media_tag, "base64"));
  return Buffer.concat([
    decipher.update(Buffer.from(row.media_ciphertext, "base64")),
    decipher.final(),
  ]);
}
