import { ensureApp } from "./center/app.mjs";
import {
  WATCH_CONCURRENCY,
  WATCH_TIMEOUT_MS,
  liveWatchLegs,
  runWatchChecks,
} from "./watch.mjs";
import { logger } from "./logger.mjs";
import { telnyxConfig } from "./mode.mjs";
import { createTelnyxClient } from "./telnyx-client.mjs";
import { publish } from "./events.mjs";

async function recordsOf(current) {
  const state = await current.ask("state", { viewer: { role: "admin" } });
  const snapshot = state?.snapshot ?? {};
  const records = { settings: snapshot.settings ?? {} };
  for (const call of snapshot.calls ?? []) {
    if (call?.id) records[`call:${call.id}`] = call;
  }
  for (const leg of snapshot.legs ?? []) {
    if (leg?.id) records[`leg:${leg.id}`] = leg;
  }
  return records;
}

// D10: reconcile local active calls with Telnyx after a restart. Each live leg
// with a call_control_id is checked with Retrieve Call Status (GET
// /v2/calls/{call_control_id}); a call is ended only when a leg there is
// already ended. Possibly-open legs from a refused hang-up are checked the
// same way and confirmed when Telnyx says they ended. Alive, unknown, or
// unreachable checks leave the call alone.
// https://developers.telnyx.com/api-reference/call-information/retrieve-a-call-status
export async function reconcileWithTelnyx(app = null, options = {}) {
  const current = app ?? (await ensureApp());
  const config = telnyxConfig();
  const records = await recordsOf(current);
  const settings = records.settings ?? {};
  if (!config.live || !settings.connectionId) return { ok: true, skipped: true, reconciled: [] };
  try {
    const targets = [...liveWatchLegs(records)];
    for (const [key, call] of Object.entries(records)) {
      if (!key.startsWith("call:") || !call || call.state !== "ended") continue;
      if (call.hangup_possibly_open !== true) continue;
      for (const [legKey, leg] of Object.entries(records)) {
        if (!legKey.startsWith("leg:") || !leg || leg.work_item_id !== call.id) continue;
        if (leg.possibly_open !== true) continue;
        const callControlId = String(leg.call_control_id ?? "").trim();
        if (!callControlId) continue;
        targets.push({
          legId: String(leg.id ?? legKey.slice("leg:".length)),
          callId: call.id,
          callControlId,
        });
      }
    }
    if (targets.length === 0) {
      return { ok: true, checked: 0, alive: 0, reconciled: [] };
    }
    const client = options.client ?? createTelnyxClient();
    const results = await runWatchChecks(client, targets, {
      timeoutMs: WATCH_TIMEOUT_MS,
      concurrency: WATCH_CONCURRENCY,
      now: options.now ?? Date.now(),
    });
    // Keep a call if any of its checked legs is still alive, unknown, or
    // could not be checked. Reconcile only when every checked leg for a call
    // reports ended.
    const outcomesByCall = new Map();
    for (const result of results) {
      const callId = result?.callId;
      if (!callId) continue;
      if (!outcomesByCall.has(callId)) outcomesByCall.set(callId, []);
      outcomesByCall.get(callId).push(result);
    }
    const reconciled = [];
    for (const [callId, checked] of outcomesByCall) {
      if (checked.length === 0) continue;
      if (!checked.every((item) => item?.outcome === "ended")) continue;
      const call = records[`call:${callId}`];
      if (call?.state === "ended" && call.hangup_possibly_open === true) {
        for (const result of checked) {
          if (!result?.callControlId) continue;
          await current.submit({
            type: "call.hangupConfirmed",
            callId,
            callControlId: result.callControlId,
            reason: "reconciled_missing_at_telnyx",
            internal: true,
          });
        }
      } else {
        await current.submit({
          type: "call.reconcileCall",
          callId,
          reason: "reconciled_missing_at_telnyx",
          internal: true,
        });
      }
      reconciled.push(callId);
    }
    if (reconciled.length > 0) publish({ type: "state", reason: "reconciled" });
    const alive = results.filter((result) => result?.outcome === "alive").length;
    logger.info("telnyx_reconcile", {
      checked: results.length,
      alive,
      reconciled: reconciled.length,
    });
    return { ok: true, checked: results.length, alive, reconciled };
  } catch (error) {
    logger.warn("telnyx_reconcile_failed", { message: error.message, status: error.status ?? 0 });
    return { ok: false, error: error.message, reconciled: [] };
  }
}
