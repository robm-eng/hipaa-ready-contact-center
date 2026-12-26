import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { verifyTelnyxSignature, publicKeyFromTelnyx } from "../lib/signature.mjs";
import { checkWebhookSignature } from "../lib/webhook-guard.mjs";

function rawPublicKeyBase64(publicKey) {
  const der = publicKey.export({ type: "spki", format: "der" });
  return der.subarray(der.length - 32).toString("base64");
}

test("verifies a Telnyx Ed25519 signature over timestamp and raw body", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyBase64 = rawPublicKeyBase64(publicKey);
  const rawBody = JSON.stringify({ data: { id: "evt_1", event_type: "call.initiated" } });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = sign(null, Buffer.from(`${timestamp}|${rawBody}`), privateKey).toString("base64");

  const ok = verifyTelnyxSignature({
    rawBody,
    signature,
    timestamp,
    publicKey: publicKeyBase64,
  });
  assert.equal(ok.ok, true);

  const bad = verifyTelnyxSignature({
    rawBody: rawBody + " ",
    signature,
    timestamp,
    publicKey: publicKeyBase64,
  });
  assert.equal(bad.ok, false);
  assert.equal(publicKeyFromTelnyx(publicKeyBase64).asymmetricKeyType, "ed25519");
});

test("rejects stale webhook timestamps", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const rawBody = "{}";
  const timestamp = String(Math.floor(Date.now() / 1000) - 1000);
  const signature = sign(null, Buffer.from(`${timestamp}|${rawBody}`), privateKey).toString("base64");
  const result = verifyTelnyxSignature({
    rawBody,
    signature,
    timestamp,
    publicKey: rawPublicKeyBase64(publicKey),
  });
  assert.equal(result.reason, "stale_timestamp");
});

test("unsigned webhooks pass only for a local demo, live fails closed, and enforced mode rejects unsigned events", () => {
  const publicHeaders = new Headers({ host: "contact-center.example.test" });
  const localHeaders = new Headers({ host: "127.0.0.1:3100" });
  // D16: live mode without TELNYX_PUBLIC_KEY must fail closed.
  const failClosed = checkWebhookSignature({
    rawBody: "{}",
    headers: publicHeaders,
    env: { TELNYX_API_KEY: "test-key" },
  });
  assert.equal(failClosed.ok, false);
  assert.equal(failClosed.mode, "fail_closed");
  assert.equal(failClosed.reason, "public_key_missing");

  // Demo bypass is only for a local loopback demo with no proxy headers.
  const demo = checkWebhookSignature({
    rawBody: "{}",
    headers: localHeaders,
    env: {},
  });
  assert.equal(demo.ok, true);
  assert.equal(demo.mode, "permissive");
  assert.match(demo.warning, /Local demo mode/);

  const publicDemo = checkWebhookSignature({
    rawBody: "{}",
    headers: publicHeaders,
    env: {},
  });
  assert.equal(publicDemo.ok, false);
  assert.equal(publicDemo.mode, "fail_closed");

  const noHost = checkWebhookSignature({
    rawBody: "{}",
    headers: new Headers(),
    env: {},
  });
  assert.equal(noHost.ok, false);

  const proxied = checkWebhookSignature({
    rawBody: "{}",
    headers: new Headers({ host: "127.0.0.1:3100", "x-forwarded-for": "203.0.113.7" }),
    env: {},
  });
  assert.equal(proxied.ok, false);

  const enforced = checkWebhookSignature({
    rawBody: "{}",
    headers: localHeaders,
    env: { TELNYX_API_KEY: "test-key", TELNYX_PUBLIC_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" },
  });
  assert.equal(enforced.ok, false);
  assert.equal(enforced.mode, "enforced");
});
