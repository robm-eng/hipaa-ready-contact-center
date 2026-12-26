// Hosted Center HTTP front: /health plus signed /submit, /ask, /press and
// /changes. Kept as plain ESM so the local tests can exercise the same code
// the Edge function entry (center-actor.ts) re-exports.
// @ts-ignore plain ESM shared with local Node proof
import { answerSoundEvent, deliverSound, tellSound } from "./fast-sound.mjs";
// @ts-ignore plain ESM shared with local Node proof
import { actorTimingFields, msSince, nowMs } from "../../timing.mjs";
// @ts-ignore plain ESM shared with local Node proof
import { verifyControlHeaders } from "../../../relay/src/contract.mjs";
// @ts-ignore plain ESM shared with local Node proof
import { usablePublicUrl } from "./actor-env.mjs";
// @ts-ignore plain ESM shared with local Node proof
import {
  copyAllowedNumbers,
  copyLimits,
  copyOfLive,
  copyStartProblems,
} from "../../copy-guard.mjs";
// @ts-ignore plain ESM shared with local Node proof
import { featureSwitches } from "../../access.mjs";
// @ts-ignore plain ESM shared with local Node proof
import { withResyncOnFailure } from "./resync.mjs";
// @ts-ignore plain ESM shared with local Node proof
import { actorClient, actorStub, tellActor, waitActor } from "./actor-calls.mjs";
// @ts-ignore plain ESM shared with local Node proof
import { redactText } from "../../redact.mjs";

const CENTER_NAME = "center";
const SENDER_NAME = "sender";

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

function withoutSound(result) {
  if (!result || typeof result !== "object" || Array.isArray(result)) return result;
  const { sound, timing, ...rest } = result;
  return rest;
}

function wakeSender(env) {
  tellActor({
    from: "front",
    to: "sender",
    binding: env?.SENDER,
    name: SENDER_NAME,
    method: "kick",
  });
}

// Answer decided in memory: tell the Sender to keep the whole press durably,
// then start Center.savePress at once (one immediate repeat) without waiting.
function triggerSavePress(center, env, result, event = null) {
  if (!result?.unsaved || !result?.pressId) return;
  const payload = result.press ?? { pressId: result.pressId, event };
  try {
    tellActor({
      from: "front",
      to: "sender",
      binding: env?.SENDER,
      name: SENDER_NAME,
      method: "queueSavePress",
      args: [payload],
    });
  } catch {
    /* the Sender retry never blocks the answer */
  }
  const save = (attempt) => {
    Promise.resolve()
      .then(() => center.savePress(payload))
      .then((reply) => {
        if (reply?.retry === true && attempt < 1) return save(attempt + 1);
      })
      .catch(() => {
        if (attempt < 1) save(attempt + 1);
      });
  };
  save(0);
}

async function deliverFrontSound(center, env, sound, syncArg, event = null) {
  const startedAt = nowMs();
  if (answerSoundEvent(event) || sound.some((item) => item?.control)) {
    tellSound(env?.ROOMS ?? null, sound);
    return { sync: null, soundMs: msSince(startedAt) };
  }
  const delivery = await deliverSound(env?.ROOMS ?? null, sound);
  const controls = (delivery.acceptedItems ?? []).filter((item) => item?.id && item?.control);
  let sync = null;
  if (controls.length > 0) {
    try {
      const confirmed = await center.confirmSound(controls, syncArg ?? null);
      if (confirmed?.sync) sync = confirmed.sync;
    } catch {
      /* the sender still owns the saved row */
    }
  }
  return { sync, soundMs: msSince(startedAt) };
}

const CENTER_SECRET_MIN_LENGTH = 32;

// Numeric-only secret-read diagnostics. Strings are never coerced or copied,
// so no secret value can appear in /health even if a workload misreports.
function secretReadFields(result) {
  const nested =
    result?.secretRead && typeof result.secretRead === "object" ? result.secretRead : {};
  const pickNumber = (raw, integer = false) => {
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return 0;
    return integer ? Math.floor(raw) : Math.round(raw);
  };
  const ms = pickNumber(
    nested.ms ?? nested.durationMs ?? result?.secretReadMs ?? result?.lastSecretReadMs,
  );
  const failures = pickNumber(
    nested.failures ?? nested.failureCount ?? result?.secretReadFailures,
    true,
  );
  return {
    secretRead: { ms, failures },
    secretReadMs: ms,
    secretReadFailures: failures,
    lastSecretReadMs: ms,
  };
}

// Ask one actor workload (CENTER or SENDER) for its own missing settings.
// The actor builds its settings from its own bindings; the function cannot
// inspect those, so /health has to ask each actor.
async function actorWorkloadHealth(env, binding, actorName) {
  const stub = actorStub(env?.[binding], actorName);
  if (!stub) {
    return { ok: false, missing: [], error: "actor_binding_missing", ...secretReadFields(null) };
  }
  if (typeof stub.health !== "function") {
    return { ok: false, missing: [], error: "actor_health_missing", ...secretReadFields(null) };
  }
  try {
    const result = await waitActor({
      from: "front",
      to: actorName,
      stub,
      method: "health",
      args: [],
    });
    const missing = Array.isArray(result?.missing)
      ? [...new Set(result.missing.map(String))].sort()
      : [];
    const ok = result?.ok !== false && missing.length === 0;
    const extra =
      Number.isFinite(Number(result?.activeCalls)) && Number(result.activeCalls) >= 0
        ? { activeCalls: Number(result.activeCalls) }
        : {};
    const fields = secretReadFields(result);
    return ok
      ? { ok: true, missing, ...extra, ...fields }
      : { ok: false, missing, ...extra, ...fields };
  } catch {
    return { ok: false, missing: [], error: "actor_unreachable", ...secretReadFields(null) };
  }
}

// Secrets are read one way only: process.env, never the binding env passed to
// fetch (a binding object is not a string and must never become text).
function hostedSecret() {
  const secret = process.env.CENTER_SECRET;
  return typeof secret === "string" && secret.length >= CENTER_SECRET_MIN_LENGTH ? secret : "";
}

// Names the hosted function needs before it can place live commands. A
// missing value must never make a saved command look simulated and sent.
export function hostedConfigMissing() {
  const missing = [];
  if (!hostedSecret()) missing.push("CENTER_SECRET");
  if (!String(process.env.TELNYX_API_KEY ?? "").trim()) missing.push("TELNYX_API_KEY");
  if (!usablePublicUrl(process.env.APP_PUBLIC_URL)) missing.push("APP_PUBLIC_URL");
  return missing.sort();
}

let loggedMissingKey = null;

export function resetHostedConfigLog() {
  loggedMissingKey = null;
}

function warnMissingConfig(missing, workloads = null) {
  const key = missing.join(",");
  if (key === loggedMissingKey) return;
  loggedMissingKey = key;
  try {
    console.warn(
      "center_config_missing",
      workloads ? { missing, workloads } : { missing },
    );
  } catch {
    /* logging never blocks a request */
  }
}

export async function centerFetch(req, env) {
  const url = new URL(req.url);
  const missing = hostedConfigMissing();
  if (req.method === "GET" && url.pathname === "/health") {
    const [center, sender] = await Promise.all([
      actorWorkloadHealth(env, "CENTER", CENTER_NAME),
      actorWorkloadHealth(env, "SENDER", SENDER_NAME),
    ]);
    const workloads = {
      function: { ok: missing.length === 0, missing, ...secretReadFields(null) },
      center,
      sender,
    };
    const allMissing = [
      ...new Set([
        ...missing,
        ...(center.missing ?? []),
        ...(sender.missing ?? []),
      ]),
    ].sort();
    const copy = copyOfLive(process.env)
      ? {
          ofLive: true,
          allowedNumbers: copyAllowedNumbers(process.env).length,
          limits: copyLimits(process.env),
          problems: copyStartProblems({ env: process.env }),
        }
      : { ofLive: false };
    const copyOk = copy.ofLive !== true || copy.problems.length === 0;
    const switches = featureSwitches(process.env);
    const ok = workloads.function.ok && center.ok && sender.ok && copyOk;
    const activeCalls = Number.isFinite(Number(center.activeCalls))
      ? Number(center.activeCalls)
      : 0;
    if (!ok) {
      warnMissingConfig(allMissing, workloads);
      return json(
        {
          ok: false,
          name: "cc-center",
          host: "edge",
          missing: allMissing,
          workloads,
          copy,
          switches,
          activeCalls,
        },
        503,
      );
    }
    return json({
      ok: true,
      name: "cc-center",
      host: "edge",
      workloads,
      copy,
      switches,
      activeCalls,
    });
  }
  if (missing.includes("CENTER_SECRET")) {
    warnMissingConfig(missing);
    return json({ ok: false, error: "not_configured", missing }, 503);
  }
  const secret = hostedSecret();
  const raw = req.method === "POST" ? await req.text() : "";
  const check = verifyControlHeaders(
    secret,
    req.headers.get("x-cc-ts"),
    req.headers.get("x-cc-sig"),
    raw,
    Math.floor(Date.now() / 1000),
  );
  if (!check.ok) return json({ ok: false, error: check.reason }, 401);
  if ((url.pathname === "/submit" || url.pathname === "/press") && missing.length > 0) {
    warnMissingConfig(missing);
    return json(
      { ok: false, error: "not_configured", code: "CENTER_NOT_CONFIGURED", missing },
      503,
    );
  }
  let body = {};
  if (raw) {
    try {
      body = JSON.parse(raw);
    } catch {
      return json({ ok: false, error: "bad_json" }, 400);
    }
  }
  try {
    if (
      (url.pathname === "/submit" && body?.event?.type === "records.clear") ||
      (url.pathname === "/press" &&
        (body?.event?.type === "records.clear" || body?.type === "records.clear"))
    ) {
      return json(
        {
          ok: false,
          error: "Record clear is internal to the Center and cannot be sent through a door.",
          code: "RECORDS_CLEAR_INTERNAL_ONLY",
        },
        403,
      );
    }
    const center = actorClient({
      from: "front",
      to: "center",
      binding: env?.CENTER,
      name: CENTER_NAME,
    });
    if (url.pathname === "/changes") {
      return json({
        ok: true,
        result: await center.changes(body?.since ?? 0, body?.epoch ?? null),
      });
    }
    if (url.pathname === "/ask") {
      return json({ ok: true, result: await center.ask(body?.name, body?.args ?? {}) });
    }
    if (url.pathname === "/press") {
      const frontStartedAt = nowMs();
      const centerStartedAt = nowMs();
      const result = await withResyncOnFailure(
        () => center.press(body ?? {}),
        () => center.resync(),
      );
      const centerMs = msSince(centerStartedAt);
      triggerSavePress(center, env, result, body?.event ?? null);
      const sound = Array.isArray(result?.sound) ? result.sound : [];
      const { sync, soundMs } = await deliverFrontSound(
        center,
        env,
        sound,
        body?.sync ?? null,
        body?.event ?? null,
      );
      wakeSender(env);
      const out = withoutSound(result);
      if (sync && out && typeof out === "object" && !Array.isArray(out)) out.sync = sync;
      return json({
        ok: true,
        result: out,
        timing: {
          front: msSince(frontStartedAt),
          center: centerMs,
          ...actorTimingFields(result?.timing),
          sound: soundMs,
        },
      });
    }
    if (url.pathname === "/submit") {
      const frontStartedAt = nowMs();
      const centerStartedAt = nowMs();
      // The platform flushes a turn at its end; if that fails after the
      // method returned, read storage again before any next turn.
      const result = await withResyncOnFailure(
        () => center.submit(body?.event, body?.sync ?? null),
        () => center.resync(),
      );
      const centerMs = msSince(centerStartedAt);
      const sound = Array.isArray(result?.sound) ? result.sound : [];
      const { sync, soundMs } = await deliverFrontSound(
        center,
        env,
        sound,
        body?.sync ?? null,
        body?.event ?? null,
      );
      wakeSender(env);
      const out = withoutSound(result);
      if (sync && out && typeof out === "object" && !Array.isArray(out)) out.sync = sync;
      return json({
        ok: true,
        result: out,
        timing: {
          front: msSince(frontStartedAt),
          center: centerMs,
          ...actorTimingFields(result?.timing),
          sound: soundMs,
        },
      });
    }
    return json({ ok: false, error: "not_found" }, 404);
  } catch (error) {
    const status = Number(error?.status) || 500;
    const code = typeof error?.code === "string" && error.code ? error.code : null;
    if (status >= 500) {
      try {
        console.warn("center_request_failed", {
          path: url.pathname,
          status,
          code,
          errorText: redactText(String(error?.message || "error")).slice(0, 500),
        });
      } catch {
        /* logging never blocks the error answer */
      }
    }
    return json(
      { ok: false, error: String(error?.message || "error"), code: error?.code ?? null },
      status,
    );
  }
}

export default {
  fetch: centerFetch,
};
