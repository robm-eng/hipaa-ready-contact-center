import { createPublicKey, verify, timingSafeEqual } from "node:crypto";

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const DEFAULT_TOLERANCE_SECONDS = 300;

export function publicKeyFromTelnyx(publicKeyBase64) {
  const raw = Buffer.from(String(publicKeyBase64).trim(), "base64");
  if (raw.length !== 32) {
    throw new Error("TELNYX_PUBLIC_KEY must be a base64-encoded 32-byte Ed25519 key");
  }
  return createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, raw]),
    format: "der",
    type: "spki",
  });
}

export function signedPayload(timestamp, rawBody) {
  return Buffer.from(`${timestamp}|${rawBody}`, "utf8");
}

export function verifyTelnyxSignature({
  rawBody,
  signature,
  timestamp,
  publicKey,
  nowSeconds = Math.floor(Date.now() / 1000),
  toleranceSeconds = DEFAULT_TOLERANCE_SECONDS,
}) {
  if (!signature || !timestamp || !publicKey) {
    return { ok: false, reason: "missing_signature" };
  }
  const ts = Number(timestamp);
  if (!Number.isFinite(ts)) return { ok: false, reason: "bad_timestamp" };
  if (Math.abs(nowSeconds - ts) > toleranceSeconds) {
    return { ok: false, reason: "stale_timestamp" };
  }
  let signatureBytes;
  try {
    signatureBytes = Buffer.from(String(signature), "base64");
  } catch {
    return { ok: false, reason: "bad_signature" };
  }
  if (signatureBytes.length !== 64) return { ok: false, reason: "bad_signature" };

  let key;
  try {
    key = typeof publicKey === "string" ? publicKeyFromTelnyx(publicKey) : publicKey;
  } catch {
    return { ok: false, reason: "bad_public_key" };
  }

  const message = signedPayload(String(timestamp), rawBody);
  const valid = verify(null, message, key, signatureBytes);
  return valid ? { ok: true } : { ok: false, reason: "bad_signature" };
}

export function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}
