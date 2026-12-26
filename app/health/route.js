import { featureSwitches } from "../../lib/access.mjs";
import { sql } from "../../lib/db.mjs";
import { pageVersion } from "../../lib/page-version.mjs";
import {
  CENTER_RELAY_URL_ENV,
  copyAllowedNumbers,
  copyLimits,
  copyOfLive,
  copyStartProblems,
  relayUrlFromEnv,
} from "../../lib/copy-guard.mjs";

export const dynamic = "force-dynamic";

function usableUrl(raw) {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value || /[<>]/.test(value)) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function value(env, name) {
  return String(env?.[name] ?? "").trim();
}

const VOICE_APP_QUERY_TIMEOUT_MS = 4000;

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("voice_app_timeout")), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// Compares the copy's saved voice application with the copy manifest's
// TELNYX_CONNECTION_ID (filled from golive/copy/voice-app.json) without
// printing either id. An import replaces the settings record and brings the
// old connectionId, so this turns false until Setup saves the copy voice app.
export function voiceAppCheck(env, storedConnectionId) {
  const expected = value(env, "TELNYX_CONNECTION_ID");
  const expectedKnown = Boolean(expected) && !/[<>]/.test(expected);
  const stored = String(storedConnectionId ?? "").trim();
  return {
    expected: expectedKnown,
    stored: Boolean(stored),
    matches: Boolean(expectedKnown && stored && stored === expected),
  };
}

export async function copyVoiceAppHealth(env = process.env, { query = sql, timeoutMs = VOICE_APP_QUERY_TIMEOUT_MS } = {}) {
  if (!copyOfLive(env)) return null;
  try {
    const rows = await withTimeout(
      Promise.resolve().then(() => query("select value from center_records where key = $1", ["settings"])),
      timeoutMs,
    );
    const row = Array.isArray(rows) ? rows[0] : null;
    let stored = "";
    try {
      const parsed = JSON.parse(String(row?.value ?? "{}"));
      stored = String(parsed?.connectionId ?? "").trim();
    } catch {
      stored = "";
    }
    return voiceAppCheck(env, stored);
  } catch {
    const expected = value(env, "TELNYX_CONNECTION_ID");
    return {
      expected: Boolean(expected) && !/[<>]/.test(expected),
      stored: false,
      matches: null,
    };
  }
}

// Public, names only: no values or secrets. Says which settings the hosted
// site still needs so golive/copy-check.mjs can explain a test copy's state.
export function siteConfigHealth(env = process.env, { voiceApp = null } = {}) {
  const missing = [];
  const copy = copyOfLive(env);
  if (!usableUrl(value(env, "APP_PUBLIC_URL"))) missing.push("APP_PUBLIC_URL");
  if (copy) {
    // A copy prefers CENTER_RELAY_URL from [env_vars]; SOFTPHONE_RELAY_URL may
    // carry the live address from an organization secret and is only a fallback.
    if (!usableUrl(value(env, CENTER_RELAY_URL_ENV)) && !usableUrl(relayUrlFromEnv(env))) {
      missing.push(CENTER_RELAY_URL_ENV);
    }
  } else if (!usableUrl(relayUrlFromEnv(env))) {
    missing.push("SOFTPHONE_RELAY_URL");
  }
  if (!usableUrl(value(env, "CENTER_URL"))) missing.push("CENTER_URL");
  if (value(env, "CENTER_SECRET").length < 32) missing.push("CENTER_SECRET");
  const switches = featureSwitches(env);
  if (switches.personLogin && !value(env, "CC_SESSION_SECRET")) missing.push("CC_SESSION_SECRET");
  if (!value(env, "TELNYX_API_KEY")) missing.push("TELNYX_API_KEY");
  if (value(env, "TELNYX_API_KEY") && !value(env, "TELNYX_PUBLIC_KEY")) missing.push("TELNYX_PUBLIC_KEY");
  if (!value(env, "CC_OPERATOR_PASSWORD")) missing.push("CC_OPERATOR_PASSWORD");
  missing.sort();
  const problems = copy ? copyStartProblems({ env }) : [];
  const copyInfo = copy
    ? {
        ofLive: true,
        allowedNumbers: copyAllowedNumbers(env).length,
        limits: copyLimits(env),
        problems,
        ...(voiceApp ? { voiceApp } : {}),
      }
    : { ofLive: false };
  return {
    ok: missing.length === 0 && problems.length === 0,
    missing,
    switches,
    copy: copyInfo,
  };
}

export async function GET(request) {
  const env = process.env;
  let checkVoice = false;
  try {
    checkVoice = new URL(request?.url ?? "").searchParams.get("copy") === "1";
  } catch {
    checkVoice = false;
  }
  // Only the copy check asks for the saved voice app: normal health probes
  // stay free of database work.
  const voiceApp = checkVoice ? await copyVoiceAppHealth(env) : null;
  return Response.json({
    ok: true,
    service: "telnyx-voice-contact-center",
    pageVersion: pageVersion(),
    config: siteConfigHealth(env, { voiceApp }),
  });
}
