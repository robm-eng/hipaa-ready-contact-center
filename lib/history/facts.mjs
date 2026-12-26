// Small report facts kept with saved call history. Pure: call in, compact
// record out. No caller name, number, or notes ever leave this module.
import { NOT_RECORDED, finalResult } from "../transfers.mjs";

const text = (value) => (typeof value === "string" && value !== "" ? value : null);

function compactWait(wait) {
  return {
    line_id: text(wait?.line_id),
    line_name: text(wait?.line_name),
    entered_at: text(wait?.entered_at),
    ended_at: text(wait?.ended_at),
    how: text(wait?.how),
  };
}

function compactPart(part) {
  return {
    id: text(part?.id) ?? null,
    agent_id: text(part?.agent_id) ?? null,
    name: text(part?.name) ?? null,
    role: text(part?.role) ?? null,
    started_at: text(part?.started_at) ?? null,
    ended_at: text(part?.ended_at) ?? null,
    outcome: text(part?.outcome) ?? null,
    recorded_at: text(part?.recorded_at) ?? null,
  };
}

function firstPartStart(parts) {
  let earliest = null;
  for (const part of parts) {
    const at = text(part.started_at);
    if (!at) continue;
    if (earliest === null || Date.parse(at) < Date.parse(earliest)) earliest = at;
  }
  return earliest;
}

function fallbackWait(call, firstLiveAt) {
  if (call.direction !== "inbound") return [];
  const lineId = text(call.queue_id) ?? text(call.line_id);
  if (!lineId) return [];
  const entered = text(call.queue_entered_at) ?? text(call.created_at);
  const ended = text(call.ended_at);
  if (firstLiveAt) {
    return [
      {
        line_id: lineId,
        line_name: text(call.line_name) ?? text(call.queue_name),
        entered_at: entered,
        ended_at: firstLiveAt,
        how: "answered",
      },
    ];
  }
  const callbackAsked =
    Boolean(text(call.callback_id)) ||
    call.ivr_stage === "callback" ||
    call.disposition === "Callback requested";
  return [
    {
      line_id: lineId,
      line_name: text(call.line_name) ?? text(call.queue_name),
      entered_at: entered,
      ended_at: ended,
      how: callbackAsked ? "callback_asked" : "abandoned",
    },
  ];
}

function fallbackPart(call, firstLiveAt) {
  const agentId = text(call.agent_id);
  if (!agentId || !firstLiveAt) return null;
  const outcome = text(call.disposition);
  return {
    id: `part_${call.id}_1`,
    agent_id: agentId,
    name: text(call.agent_name),
    role: "owner",
    started_at: firstLiveAt,
    ended_at: text(call.ended_at),
    outcome,
    recorded_at: outcome ? text(call.disposition_at) ?? text(call.updated_at) : null,
  };
}

export function callFacts(call) {
  const source = call && typeof call === "object" ? call : {};
  const sourceParts = Array.isArray(source.parts) ? source.parts : [];
  const liveAt = firstPartStart(sourceParts) ?? text(source.connected_at);
  const parts = sourceParts.length > 0
    ? sourceParts.map(compactPart)
    : [fallbackPart(source, liveAt)].filter(Boolean);
  const waits = Array.isArray(source.waits)
    ? source.waits.map(compactWait)
    : fallbackWait(source, liveAt);
  const result = finalResult(source);
  return {
    id: text(source.id),
    created_at: text(source.created_at),
    connected_at: text(source.connected_at),
    live_at: liveAt,
    ended_at: text(source.ended_at),
    direction: text(source.direction),
    line_id: text(source.queue_id) ?? text(source.line_id),
    callback_id: text(source.callback_id),
    waits,
    parts,
    final_result: result === null || result === undefined ? NOT_RECORDED : result,
  };
}
