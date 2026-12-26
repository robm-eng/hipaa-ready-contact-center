import { createCallEngine } from "../call-engine.mjs";
import { liveCall } from "../ui-state.mjs";
import * as lineRules from "../lines.mjs";
import { onCallChanged } from "../supervision.mjs";
import { relayWanted } from "../transfers.mjs";
import { appendAudit } from "./audit.mjs";
import { withLines, toCommandSpec } from "./lines.mjs";
import { applyTurnRecording } from "./recording.mjs";
import { recordingSettingsFromRecord } from "../recording/call-rules.mjs";

const PREFIXES = {
  agent: "agent:",
  queue: "queue:",
  contact: "contact:",
  route: "route:",
  call: "call:",
  leg: "leg:",
  callback: "callback:",
  presence: "presence:",
};

// Calls that were already finished when a turn built its engine: they are
// kept out of the engine (no hydrate of finished calls) but still moved to
// history by the turn that sees them.
const engineFinished = new WeakMap();

export function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

// Deep value equality without building and sorting JSON strings for every
// record on every turn (200 waiting calls is ~500 KB of records per turn).
function sameValue(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    return false;
  }
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!sameValue(a[i], b[i])) return false;
    }
    return true;
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    if (!sameValue(a[key], b[key])) return false;
  }
  return true;
}

function hasRecord(records, key) {
  return (
    Object.prototype.hasOwnProperty.call(records, key) &&
    records[key] !== undefined &&
    records[key] !== null
  );
}

// A finished call left behind with an open or unresolved part still needs the
// next tick to heal its parts before it can move to history.
function finishedCallNeedsHeal(call) {
  if (!["ended", "transferred"].includes(call.state)) return false;
  const parts = Array.isArray(call.parts) ? call.parts : [];
  for (const part of parts) {
    if (!part || typeof part !== "object") continue;
    if (part.ended_at == null) return true;
    if (call.disposition && part.outcome == null) return true;
  }
  return false;
}

// Builds a fresh engine from the Center's stored live records for one turn.
export function engineFromCallRecords(records) {
  // Start from empty lists so the engine does not clone the sample seed data
  // only to replace it from the saved records in hydrate.
  const engine = createCallEngine({
    agents: [],
    queues: [],
    contacts: [],
    routes: [],
    settings: {},
  });
  // Finished calls already saved to history (or waiting for the history
  // writer) are not live engine state. Keep every still-live call, including
  // wrap-up and hang-up recheck calls, and drop legs that belong only to a
  // finished call.
  const calls = [];
  const legs = [];
  const agents = [];
  const queues = [];
  const contacts = [];
  const routes = [];
  const callbacks = [];
  const presenceEntries = [];
  const finishedCallIds = new Set();
  const finishedCallKeys = [];
  for (const key in records) {
    const value = records[key];
    const first = key.charCodeAt(0);
    if (first === 99) {
      // "c": call:, callback:, contact:
      if (key.startsWith(PREFIXES.call)) {
        if (!value || typeof value !== "object") continue;
        if (liveCall(value) || finishedCallNeedsHeal(value)) calls.push(value);
        else {
          finishedCallIds.add(String(value.id ?? key.slice(PREFIXES.call.length)));
          finishedCallKeys.push(key);
        }
      } else if (key.startsWith(PREFIXES.callback)) {
        if (value && typeof value === "object") callbacks.push(value);
      } else if (key.startsWith(PREFIXES.contact)) {
        if (value && typeof value === "object") contacts.push(value);
      }
    } else if (first === 108) {
      if (!key.startsWith(PREFIXES.leg)) continue;
      if (value && typeof value === "object") legs.push(value);
    } else if (first === 97) {
      if (!key.startsWith(PREFIXES.agent)) continue;
      if (value && typeof value === "object") agents.push(value);
    } else if (first === 113) {
      if (!key.startsWith(PREFIXES.queue)) continue;
      if (value && typeof value === "object") queues.push(value);
    } else if (first === 114) {
      if (!key.startsWith(PREFIXES.route)) continue;
      if (value && typeof value === "object") routes.push(value);
    } else if (first === 112) {
      if (!key.startsWith(PREFIXES.presence)) continue;
      if (value && typeof value === "object") presenceEntries.push([key, value]);
    }
  }
  let liveLegs = legs;
  if (finishedCallIds.size > 0) {
    liveLegs = [];
    const finishedLegs = new Map();
    for (const leg of legs) {
      const callId = String(leg.work_item_id ?? "");
      if (!finishedCallIds.has(callId)) {
        liveLegs.push(leg);
        continue;
      }
      const list = finishedLegs.get(callId);
      if (list) list.push({ key: `leg:${leg.id}`, leg });
      else finishedLegs.set(callId, [{ key: `leg:${leg.id}`, leg }]);
    }
    engineFinished.set(engine, { callKeys: finishedCallKeys, legsByCall: finishedLegs });
  }
  engine.hydrate(
    {
      agents,
      queues,
      contacts,
      routes,
      dispositions: Array.isArray(records.dispositions) ? records.dispositions : undefined,
      calls,
      legs: liveLegs,
      callbacks,
      settings: records.settings && typeof records.settings === "object" ? records.settings : undefined,
    },
    { preserveCallerSpeech: true },
  );
  for (const [key, value] of presenceEntries) {
    const agentId = key.slice(PREFIXES.presence.length);
    if (agentId === "grace") continue;
    try {
      engine.setBrowserPresence(
        agentId,
        {
          tab: value.tab,
          ready: value.ready,
          mic: value.mic,
          epoch: value.epoch,
          seq: value.seq,
          lastSeenMs: value.last_seen_ms,
        },
        Number(value.updated_at ? Date.parse(value.updated_at) : value.last_seen_ms) || Date.now(),
      );
    } catch {
      // Presence for an agent no longer in the roster is ignored.
    }
  }
  const grace = records["presence:grace"];
  if (grace && Number.isFinite(Number(grace.until))) {
    engine.setPresenceGraceUntil(Number(grace.until));
  }
  engine.setRecordingNotice?.(recordingSettingsFromRecord(records).noticeText);
  return engine;
}

export function captureEngineRecords(engine, snapshot = engine.snapshot({ view: false })) {
  const out = {};
  for (const agent of snapshot.agents) out[`agent:${agent.id}`] = agent;
  for (const queue of snapshot.queues) out[`queue:${queue.id}`] = queue;
  for (const contact of snapshot.contacts) out[`contact:${contact.id}`] = contact;
  for (const route of snapshot.routes) out[`route:${route.phone_number}`] = route;
  out.dispositions = snapshot.dispositions;
  out.settings = snapshot.settings;
  for (const call of snapshot.calls) out[`call:${call.id}`] = call;
  for (const leg of snapshot.legs) out[`leg:${leg.id}`] = leg;
  for (const callback of snapshot.callbacks) out[`callback:${callback.id}`] = callback;
  for (const agent of snapshot.agents) {
    const entry = engine.getBrowserPresence(agent.id);
    if (entry) out[`presence:${agent.id}`] = entry;
  }
  const graceUntil = engine.presenceGraceDeadline();
  if (graceUntil) out["presence:grace"] = { until: graceUntil };
  return out;
}

export function extractCommands(result) {
  if (Array.isArray(result)) {
    return result.every((item) => item && typeof item === "object" && typeof item.type === "string")
      ? result
      : [];
  }
  if (result && typeof result === "object" && Array.isArray(result.commands)) {
    return result.commands;
  }
  return [];
}

function summarizeResult(result, commands) {
  if (Array.isArray(result)) {
    if (commands === result) return { ok: true, commands: result.length };
    return clone(result);
  }
  if (result && typeof result === "object" && Array.isArray(result.commands)) {
    const copy = clone(result);
    copy.commandCount = copy.commands.length;
    delete copy.commands;
    return copy;
  }
  return result === undefined ? null : clone(result);
}

function moveFinishedCall(state, call, callKey, legs, now, keys, events) {
  const parts = Array.isArray(call.parts) ? call.parts : [];
  if (parts.some((part) => part.ended_at == null || part.outcome == null)) return;
  if (call.transfer && call.state !== "ended") return;
  if (liveCall(call)) return;
  if (legs.some((entry) => entry.leg && entry.leg.state !== "ended")) return;
  const callId = call.id;
  const historyKey = `history:${callId}`;
  if (Object.prototype.hasOwnProperty.call(state, callKey)) {
    delete state[callKey];
    keys.push(callKey);
  }
  for (const entry of legs) {
    if (!Object.prototype.hasOwnProperty.call(state, entry.key)) continue;
    delete state[entry.key];
    keys.push(entry.key);
  }
  // A history row may already exist (for example a saved row still waiting
  // for the history writer). Never leave the finished live call and legs
  // behind beside it, and never overwrite the saved history row.
  if (!state[historyKey]) {
    state[historyKey] = {
      id: callId,
      call: clone(call),
      legs: clone(legs.map((entry) => entry.leg).filter(Boolean)),
      finishedAt: now,
      ...(Array.isArray(events) ? { events: clone(events) } : {}),
    };
    keys.push(historyKey);
  }
}

function moveFinishedCalls(state, snapshot, now, keys, events, engine) {
  for (const call of snapshot.calls) {
    const callLegs = snapshot.legs
      .filter((leg) => leg.work_item_id === call.id)
      .map((leg) => ({ key: `leg:${leg.id}`, leg }));
    moveFinishedCall(state, call, `call:${call.id}`, callLegs, now, keys, events);
  }
  // Finished calls left in records before this turn were not hydrated into
  // the engine; still move them to history (and drop their legs) in this turn.
  const finished = engine ? engineFinished.get(engine) : null;
  if (!finished) return;
  for (const callKey of finished.callKeys) {
    const call = state[callKey];
    if (!call || typeof call !== "object") continue;
    const callId = String(call.id ?? callKey.slice(PREFIXES.call.length));
    const legs = finished.legsByCall.get(callId) ?? [];
    moveFinishedCall(state, call, callKey, legs, now, keys, events);
  }
}

// Browser calls hold and mute through the relay, not a Telnyx conference.
// The engine returns hold/unhold for both kinds; turn the browser case into
// the saved relay body now so the sender never has to rebuild it.
function browserCommands(type, engine, event, commands) {
  if (!["call.hold", "call.unhold", "call.mute"].includes(type)) return commands;
  const call = engine.callById(event.callId);
  if (!call || call.staff_audio !== "browser") return commands;
  if (type === "call.mute") {
    // Browser mute lives in the capture worklet and the relay, never a Telnyx
    // conference command, so it is confirmed in the same turn.
    engine.confirmControl(event.callId, "mute", true);
    return [];
  }
  const relay = engine.relayControlForCall(call);
  if (!relay) return commands;
  const control = type === "call.hold" ? "hold" : "unhold";
  // The body above is built from the wanted state (hold_pending); confirm in
  // the same turn so one save already holds or bridges the call.
  engine.confirmControl(event.callId, control, true);
  return [{ ...relay, control }];
}
function isoAt(ms) {
  return new Date(ms).toISOString();
}

function closeOpenPart(part, endedAt) {
  if (part.ended_at != null) return false;
  part.ended_at = endedAt;
  part.end_reason = "call_ended";
  part.preset = part.preset ?? null;
  return true;
}

// Plain hang-up and plain outcome (not the transfer screen's own actions)
// still finish any transfer/bring-in parts on the call for that staff person.
function settlePlainCallParts(engine, type, event, result, now) {
  if (type !== "call.hangup" && type !== "call.dispose") return;
  const callId = event?.callId ?? result?.call?.id ?? null;
  if (!callId) return;
  const call = engine.callById(callId);
  if (!call || !Array.isArray(call.parts) || call.parts.length === 0) return;
  const parts = call.parts.map((part) => ({ ...part }));
  const endedAt = call.ended_at ?? isoAt(now);
  let changed = false;
  if (type === "call.hangup" && call.state === "ended") {
    for (const part of parts) {
      if (closeOpenPart(part, endedAt)) changed = true;
    }
  }
  if (type === "call.dispose" && call.disposition) {
    for (const part of parts) {
      if (closeOpenPart(part, endedAt)) changed = true;
    }
    const actorId = event?.agentId ?? call.agent_id ?? null;
    const mine = [...parts]
      .filter((part) => part.agent_id === actorId)
      .sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0))
      .at(-1);
    if (mine && mine.outcome == null) {
      mine.outcome = String(event?.disposition ?? call.disposition).trim();
      mine.recorded_at = isoAt(now);
      changed = true;
    }
  }
  if (changed) engine.replaceRecords({ calls: [{ ...call, parts }] });
}

// A call saved by an older build with plain hang-up/outcome left its parts
// open and without outcome. The next tick closes them with the saved result.
function healFinishedCallParts(engine, now) {
  const calls = [];
  for (const call of engine.snapshot({ view: false }).calls) {
    if (!["ended", "transferred"].includes(call.state)) continue;
    if (!Array.isArray(call.parts) || call.parts.length === 0) continue;
    const parts = call.parts.map((part) => ({ ...part }));
    const endedAt = call.ended_at ?? isoAt(now);
    let changed = false;
    for (const part of parts) {
      if (closeOpenPart(part, endedAt)) changed = true;
      if (
        call.disposition &&
        part.outcome == null &&
        part.role !== "joined_out_loud" &&
        (part.agent_id === call.agent_id || parts.length === 1)
      ) {
        part.outcome = String(call.disposition).trim();
        part.recorded_at = endedAt;
        changed = true;
      }
    }
    if (changed) calls.push({ ...call, parts });
  }
  if (calls.length) engine.replaceRecords({ calls });
}

// Any call that reached ended this turn settles its line/callback state once.
// A connected call still in wrap-up waits for call.dispose before settling.
function settleEndedCalls(engine, before, type, now, settle, applyOffers) {
  const commands = [];
  const events = [];
  const settleResult =
    settle?.result ?? (type === "call.dialFailed" ? "dial_failed" : undefined);
  for (const [key, beforeCall] of Object.entries(before)) {
    if (!key.startsWith("call:") || !beforeCall || typeof beforeCall !== "object") continue;
    const callId = beforeCall.id ?? key.slice(PREFIXES.call.length);
    const afterCall = engine.callById(callId);
    if (!afterCall) continue;
    const newlyEnded = beforeCall.state !== "ended" && afterCall.state === "ended";
    const wrapupDone =
      type === "call.dispose" &&
      beforeCall.state === "ended" &&
      afterCall.state === "ended" &&
      Boolean(afterCall.disposition) &&
      !beforeCall.disposition;
    if (!newlyEnded && !wrapupDone) continue;
    const agent = afterCall.agent_id ? engine.getAgent(afterCall.agent_id) : null;
    const hasPendingPartWrap =
      Array.isArray(afterCall.parts) &&
      afterCall.parts.some(
        (part) => part && part.agent_id === afterCall.agent_id && part.outcome == null,
      );
    if (
      afterCall.connected_at &&
      (!afterCall.disposition || hasPendingPartWrap) &&
      agent?.status === "Busy"
    ) {
      continue;
    }
    const turn = withLines(
      engine,
      (linesState, args) => lineRules.onCallEnded(linesState, args),
      {
        callId,
        now,
        ...(settleResult !== undefined ? { result: settleResult } : {}),
      },
    );
    commands.push(...(turn.commands ?? []));
    events.push(...(turn.events ?? []));
    const offers = turn.offers ?? [];
    if (offers.length) commands.push(...applyOffers(engine, offers, now));
  }
  return { commands, events };
}

// After one turn changed a call, let supervision decide who may stay:
// listening survives hold and handover, coaching and joining drop to listen
// when the call moved under them. One body command reflects the new state and
// every ending gets its audit row in this same save.
function supervisionCallChanged(engine, before, now, state, keys) {
  const commands = [];
  const notices = [];
  const supervised = Object.entries(before).some(
    ([key, value]) =>
      key.startsWith("call:") && Array.isArray(value?.supervision) && value.supervision.length > 0,
  );
  if (!supervised) return { commands, notices };
  const snapshot = engine.snapshot({ view: false });
  const auditChanges = {};
  const auditKeys = [];
  for (const call of snapshot.calls) {
    const entries = Array.isArray(call.supervision) ? call.supervision : [];
    if (entries.length === 0) continue;
    const previous = before[`call:${call.id}`];
    if (previous && sameValue(previous, call)) continue;
    const changed = onCallChanged(call, { now });
    if (!changed?.ok || changed.saveFirst !== true) continue;
    if (!sameValue(call, changed.call)) engine.replaceRecords({ calls: [changed.call] });
    if ((changed.commands ?? []).some((cmd) => cmd?.t === "body")) {
      commands.push({
        kind: "relay_control",
        callId: call.id,
        body: relayWanted(changed.call),
      });
    }
    notices.push(...(changed.notices ?? []));
    for (const row of changed.log ?? []) appendAudit(state, auditChanges, auditKeys, row, now);
  }
  for (const key of auditKeys) {
    state[key] = auditChanges[key];
    keys.push(key);
  }
  return { commands, notices };
}

// Runs one engine operation on a fresh engine built from the stored records,
// writes the changed engine records back to the turn copy and returns only the
// reported keys, saved commands and a summary of the result.
export function runEnginePlan(
  state,
  now,
  type,
  event,
  invoke,
  afterInvoke = null,
  settle = null,
  applyOffers,
) {
  const engine = engineFromCallRecords(state);
  engine.setTurnNow?.(now);
  const before = captureEngineRecords(engine);
  const result = invoke(engine);
  settlePlainCallParts(engine, type, event, result, now);
  if (type === "call.tick" || event?.type === "call.tick") healFinishedCallParts(engine, now);
  let commands = extractCommands(result);
  const settled = settleEndedCalls(engine, before, type, now, settle, applyOffers);
  if (settled.commands.length) commands = [...commands, ...settled.commands];
  if (afterInvoke) {
    const extra = afterInvoke(engine, result);
    if (Array.isArray(extra) && extra.length) commands = [...commands, ...extra];
  }
  // Confirm browser hold/unhold/mute in the same save before recording and
  // supervision read the call, so one turn sees the final state.
  commands = browserCommands(type, engine, event, commands);
  // One place for call.recording: compare the call before and after this turn
  // and let the pure recording rules give the change and the commands.
  const recorded = applyTurnRecording(engine, before, state, type, event, now);
  if (recorded?.commands?.length) commands = [...commands, ...recorded.commands];
  const keys = [];
  const changedCalls = supervisionCallChanged(engine, before, now, state, keys);
  if (changedCalls.commands.length) commands = [...commands, ...changedCalls.commands];
  const afterSnapshot = engine.snapshot({ view: false });
  const after = captureEngineRecords(engine, afterSnapshot);

  const allKeys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of allKeys) {
    const hadBefore = hasRecord(before, key);
    const hasAfter = hasRecord(after, key);
    if (!hasAfter) {
      if (hadBefore || hasRecord(state, key)) {
        delete state[key];
        keys.push(key);
      }
      continue;
    }
    if (!hadBefore || !sameValue(before[key], after[key])) {
      state[key] = clone(after[key]);
      keys.push(key);
    }
  }
  const baseEvents =
    result && typeof result === "object" && !Array.isArray(result) && Array.isArray(result.events)
      ? result.events
      : [];
  const mergedEvents = settled.events.length
    ? [...baseEvents, ...settled.events]
    : baseEvents;
  let outcomeResult =
    settled.events.length && result && typeof result === "object" && !Array.isArray(result)
      ? { ...result, events: mergedEvents }
      : result;
  if (changedCalls.notices.length) {
    const baseNotices =
      outcomeResult && typeof outcomeResult === "object" && !Array.isArray(outcomeResult) &&
      Array.isArray(outcomeResult.notices)
        ? outcomeResult.notices
        : [];
    outcomeResult =
      outcomeResult && typeof outcomeResult === "object" && !Array.isArray(outcomeResult)
        ? { ...outcomeResult, notices: [...baseNotices, ...changedCalls.notices] }
        : { ok: true, notices: [...baseNotices, ...changedCalls.notices] };
  }
  moveFinishedCalls(
    state,
    afterSnapshot,
    now,
    keys,
    mergedEvents.length ? mergedEvents : undefined,
    engine,
  );

  return {
    keys,
    commands: commands.map(toCommandSpec),
    result: summarizeResult(outcomeResult, commands),
  };
}
