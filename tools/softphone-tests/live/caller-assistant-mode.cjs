// Temporarily sets the stored caller assistant (+12028675302) instructions so
// the softphone live calls work: inbound calls pass their own per-call
// instructions, but an app-placed outgoing call is answered by the stored
// assistant, which must say the caller test phrase. Saves the original
// instructions and time limit to a 0600 snapshot and restores them verbatim.
// CALLER_LIMIT_SECS=<1..300> with --set also updates telephony_settings
// time_limit_secs (default: leave the limit as it is).
// Usage: node live/caller-assistant-mode.cjs --set [CALLER_LIMIT_SECS=n] | --restore | --status
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const config = require("../config.cjs");
const liveOps = require("./live-ops.cjs");

const SNAPSHOT =
  process.env.SOFTPHONE_CALLER_SNAPSHOT ||
  path.join(config.CC_SWARM, "evidence", "softphone", "caller-assistant-snapshot.json");
const DEFAULT_SAVED_LIMIT = 120;
const MAX_LIMIT_SECS = 300;
const mode = process.argv[2];

function testInstructions() {
  // Temporary caller-assistant text. liveOps.callerInstructions includes the
  // wait-quietly-on-hold wording (up to three minutes, never hang up because
  // of silence) for both the stored outgoing-call mode and the per-call
  // incoming chat mode.
  return liveOps.callerInstructions("caller_a");
}

function requestedLimit() {
  const raw = process.env.CALLER_LIMIT_SECS;
  if (raw == null || String(raw).trim() === "") return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > MAX_LIMIT_SECS) {
    throw new Error(`CALLER_LIMIT_SECS must be an integer from 1 to ${MAX_LIMIT_SECS}`);
  }
  return n;
}

function savedLimit(snap) {
  const n = Number(snap?.time_limit_secs);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_SAVED_LIMIT;
}

function mergedTelephony(assistant, limit) {
  return { ...(assistant?.telephony_settings || {}), time_limit_secs: limit };
}

async function getAssistant(id) {
  const out = await liveOps.telnyx("GET", `/ai/assistants/${encodeURIComponent(id)}`);
  return out?.data || out;
}

async function main() {
  const id = liveOps.callerAssistantId();
  if (!id) throw new Error("caller assistant id not found");
  const before = await getAssistant(id);
  const tools = (before.tools || []).map((t) => t.type);
  if (!tools.includes("send_dtmf")) throw new Error("caller assistant has no send_dtmf tool");
  if (mode === "--status") {
    console.log(JSON.stringify({ id, tools, time_limit_secs: before?.telephony_settings?.time_limit_secs ?? null, snapshot: fs.existsSync(SNAPSHOT), hasPhrase: String(before.instructions || "").includes(config.CALLERS.caller_a.phrase) }));
    return;
  }
  if (mode === "--set") {
    const limit = requestedLimit();
    if (!fs.existsSync(SNAPSHOT)) {
      fs.mkdirSync(path.dirname(SNAPSHOT), { recursive: true, mode: 0o700 });
      fs.writeFileSync(SNAPSHOT, JSON.stringify({ assistantId: id, savedAt: new Date().toISOString(), instructions: before.instructions, tools: before.tools, time_limit_secs: before?.telephony_settings?.time_limit_secs ?? null }, null, 2) + "\n", { mode: 0o600 });
      fs.chmodSync(SNAPSHOT, 0o600);
    }
    const snap = JSON.parse(fs.readFileSync(SNAPSHOT, "utf8"));
    if (snap.assistantId !== id) throw new Error("snapshot assistant id mismatch");
    const desired = testInstructions();
    const body = { instructions: desired };
    if (limit != null) body.telephony_settings = mergedTelephony(before, limit);
    await liveOps.telnyx("POST", `/ai/assistants/${encodeURIComponent(id)}`, body);
    const after = await getAssistant(id);
    if (after.instructions !== desired) throw new Error("instructions did not persist");
    const afterLimit = after?.telephony_settings?.time_limit_secs ?? null;
    if (limit != null && afterLimit !== limit) throw new Error("time limit did not persist: " + afterLimit);
    console.log(JSON.stringify({ id, mode: "set", tools, phrases: (after.instructions.match(new RegExp(config.CALLERS.caller_a.phrase, "g")) || []).length, time_limit_secs: afterLimit, snapshotSaved: true, saved_time_limit_secs: savedLimit(snap) }));
    return;
  }
  if (mode === "--restore") {
    if (!fs.existsSync(SNAPSHOT)) throw new Error("no snapshot to restore");
    const snap = JSON.parse(fs.readFileSync(SNAPSHOT, "utf8"));
    if (snap.assistantId !== id) throw new Error("snapshot assistant id mismatch");
    const wantLimit = savedLimit(snap);
    const current = await getAssistant(id);
    await liveOps.telnyx("POST", `/ai/assistants/${encodeURIComponent(id)}`, {
      instructions: snap.instructions,
      telephony_settings: mergedTelephony(current, wantLimit),
    });
    const after = await getAssistant(id);
    if (after.instructions !== snap.instructions) throw new Error("instructions not restored");
    const afterTools = (after.tools || []).map((t) => t.type);
    if (JSON.stringify(afterTools) !== JSON.stringify((snap.tools || []).map((t) => t.type))) throw new Error("tools changed");
    const limit = after?.telephony_settings?.time_limit_secs ?? null;
    if (limit !== wantLimit) throw new Error("time limit not restored: " + limit + " (wanted " + wantLimit + ")");
    console.log(JSON.stringify({ id, mode: "restore", restored: true, tools: afterTools, time_limit_secs: limit, saved_time_limit_secs: wantLimit }));
    return;
  }
  throw new Error("usage: --set [CALLER_LIMIT_SECS=n] | --restore | --status");
}

main().catch((error) => {
  console.error("caller-assistant-mode error: " + String(error.message || error).slice(0, 240));
  process.exit(1);
});
