import { telnyxConfig } from "./mode.mjs";
import { verifyTelnyxSignature } from "./signature.mjs";
import { logger } from "./logger.mjs";

function headerHost(headers) {
  const raw = String(headers?.get?.("host") ?? "").split(",")[0].trim().toLowerCase();
  if (!raw) return "";
  if (raw.startsWith("[")) {
    const end = raw.indexOf("]");
    return end === -1 ? raw : raw.slice(0, end + 1);
  }
  return raw.split(":")[0];
}

function isLocalDemoWebhookRequest(headers, env) {
  if (env.TELNYX_RUNTIME_BINDINGS || env.EC_SQLDB_ROUTER_URL) return false;
  if (!["127.0.0.1", "localhost", "[::1]"].includes(headerHost(headers))) return false;
  if (["cf-ray", "cf-connecting-ip", "forwarded"].some((name) => headers?.get?.(name))) return false;
  const forwardedHost = headers?.get?.("x-forwarded-host");
  if (forwardedHost) {
    const host = String(forwardedHost).split(",")[0].trim().toLowerCase().replace(/^\[|\]$/g, "").split(":")[0];
    if (!["127.0.0.1", "localhost", "::1"].includes(host)) return false;
  }
  const forwardedFor = headers?.get?.("x-forwarded-for");
  if (forwardedFor) {
    const first = String(forwardedFor).split(",")[0].trim().toLowerCase().replace(/^\[|\]$/g, "");
    if (!["127.0.0.1", "::1", "localhost"].includes(first)) return false;
  }
  return true;
}

// D16: fail closed when TELNYX_PUBLIC_KEY is missing in live or hosted mode.
// Only a local demo request (loopback host, no proxy/platform binding) may run
// keyless, and it says so loudly. No unsigned webhook is accepted elsewhere.
export function checkWebhookSignature({ rawBody, headers, env = process.env }) {
  const config = telnyxConfig(env);
  const signature = headers?.get?.("telnyx-signature-ed25519");
  const timestamp = headers?.get?.("telnyx-timestamp");

  if (!config.signatureEnforced) {
    if (config.live) {
      logger.warn("webhook_signature_rejected", {
        reason: "public_key_missing",
        mode: "fail_closed",
      });
      return {
        ok: false,
        mode: "fail_closed",
        reason: "public_key_missing",
        warning: "TELNYX_PUBLIC_KEY is required in live mode. Unsigned webhooks are rejected.",
      };
    }
    if (!isLocalDemoWebhookRequest(headers, env)) {
      logger.warn("webhook_signature_rejected", {
        reason: "demo_not_local",
        mode: "fail_closed",
      });
      return {
        ok: false,
        mode: "fail_closed",
        reason: "demo_not_local",
        warning: "Unsigned demo webhooks are accepted only for local loopback demos.",
      };
    }
    logger.warn("webhook_signature_permissive", {
      reason: "demo_mode_without_public_key",
    });
    return {
      ok: true,
      mode: "permissive",
      warning: "Local demo mode accepts unsigned webhooks because TELNYX_PUBLIC_KEY is not set.",
    };
  }

  const result = verifyTelnyxSignature({
    rawBody,
    signature,
    timestamp,
    publicKey: config.publicKey,
  });
  if (!result.ok) {
    logger.warn("webhook_signature_rejected", { reason: result.reason });
    return { ok: false, mode: "enforced", reason: result.reason };
  }
  return { ok: true, mode: "enforced" };
}
