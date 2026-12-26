// Storm rules: one short function each. check(records, sentCommands) returns
// human-readable violation strings; an empty list means every rule held.
import { callDeadlines } from "../../lib/center/tick.mjs";
import { featureSwitches } from "../../lib/access.mjs";

const TERMINAL = new Set(["ended", "transferred"]);
const WAITING = new Set(["ivr", "queued", "agent_ringing", "agent_answered", "customer_dialing"]);

function liveCalls(records) {
  return Object.entries(records ?? {})
    .filter(([key, value]) => key.startsWith("call:") && value && value.id)
    .map(([, call]) => call);
}

function legsOf(records, callId) {
  return Object.entries(records ?? {})
    .filter(([key, value]) => key.startsWith("leg:") && value && value.work_item_id === callId)
    .map(([, leg]) => leg);
}

function agents(records) {
  return Object.entries(records ?? {})
    .filter(([key, value]) => key.startsWith("agent:") && value && value.id)
    .map(([, agent]) => agent);
}

function oneOwnerPerCall(records) {
  const out = [];
  for (const call of liveCalls(records)) {
    const activeAgentLegs = legsOf(records, call.id).filter(
      (leg) => leg.leg_role === "agent" && leg.state !== "ended",
    );
    if (activeAgentLegs.length > 1) {
      out.push(`call ${call.id} has ${activeAgentLegs.length} active agent legs`);
    }
    if (
      ["queued", "agent_ringing", "agent_answered", "customer_dialing"].includes(call.state) &&
      call.agent_id &&
      call.offered_agent_id &&
      call.agent_id !== call.offered_agent_id
    ) {
      out.push(`call ${call.id} owner ${call.agent_id} differs from offered ${call.offered_agent_id}`);
    }
  }
  return out;
}

function oneCallPerAgent(records) {
  const out = [];
  const calls = liveCalls(records);
  for (const agent of agents(records)) {
    const active = calls.filter(
      (call) => call.agent_id === agent.id && !TERMINAL.has(call.state),
    );
    if (active.length > 1) {
      out.push(`agent ${agent.id} has ${active.length} active calls: ${active.map((c) => c.id).join(", ")}`);
    }
  }
  return out;
}

function busyHasCall(records) {
  const out = [];
  const calls = liveCalls(records);
  for (const agent of agents(records)) {
    if (agent.status !== "Busy") continue;
    const hasCall = calls.some(
      (call) =>
        call.agent_id === agent.id ||
        call.offered_agent_id === agent.id ||
        call.transfer?.to === agent.id ||
        call.transfer?.from === agent.id ||
        call.joining?.agentId === agent.id ||
        (Array.isArray(call.parts) &&
          call.parts.some(
            (part) =>
              part.agent_id === agent.id && (!part.ended_at || part.outcome == null),
          )),
    );
    if (!hasCall) out.push(`agent ${agent.id} is Busy without a call`);
  }
  return out;
}

function relayBodies(sentCommands) {
  return (sentCommands ?? []).filter((item) => item && item.kind === "relay" && item.body);
}

// Hold means the caller hears nobody: talk is empty whenever hold is true.
function holdSilencesStaff(_records, sentCommands) {
  const out = [];
  for (const item of relayBodies(sentCommands)) {
    const body = item.body;
    if (body.hold === true && Array.isArray(body.talk) && body.talk.length > 0) {
      out.push(`room ${item.room} hold=true still talks to ${body.talk.join(", ")}`);
    }
  }
  return out;
}

// The caller's talk list never includes consult participants or a coach.
function callerNeverHearsConsultOrCoach(_records, sentCommands) {
  const out = [];
  for (const item of relayBodies(sentCommands)) {
    const body = item.body;
    const talk = new Set(Array.isArray(body.talk) ? body.talk : []);
    const consult = Array.isArray(body.consult) ? body.consult : [];
    for (const id of consult) {
      if (talk.has(id)) {
        out.push(`room ${item.room} caller hears consult ${id}`);
      }
    }
    for (const coach of Array.isArray(body.coach) ? body.coach : []) {
      if (coach?.by && talk.has(coach.by)) {
        out.push(`room ${item.room} caller hears coach ${coach.by}`);
      }
      for (const to of Array.isArray(coach?.to) ? coach.to : []) {
        if (!talk.has(to) && !consult.includes(to)) {
          out.push(`room ${item.room} coach ${coach.by} reaches non-participant ${to}`);
        }
      }
    }
  }
  return out;
}

// A resend with the same command_id is safe when the first attempt was not
// confirmed applied: timeout or no response (status 0), rate limited (429) or
// timeout (408), and 5xx. lib/telnyx-errors.mjs retries all of these with the
// same command_id by design; only a resend after a clear success/refusal is a
// duplicate.
function isTimeoutOr5xx(entry) {
  if (!entry) return false;
  if (entry.timeout === true) return true;
  const status = Number(entry.status);
  if (status === 0) return true;
  return status === 408 || status === 429 || status >= 500;
}

function noDuplicateCommandId(_records, sentCommands) {
  const out = [];
  const last = new Map();
  for (const item of sentCommands ?? []) {
    if (!item || item.kind !== "telnyx") continue;
    const id = item.commandId;
    if (!id) continue;
    if (last.has(id)) {
      const previous = last.get(id);
      if (!isTimeoutOr5xx(previous)) {
        out.push(`command_id ${id} sent twice after status ${previous.status}`);
      }
    }
    last.set(id, item);
  }
  return out;
}

function finishedControlIds(records) {
  const finished = new Map();
  for (const [key, value] of Object.entries(records ?? {})) {
    if (key.startsWith("history:") && value?.call) {
      const call = value.call;
      const legs = Array.isArray(value.legs) ? value.legs : [];
      for (const leg of legs) {
        if (leg?.call_control_id) finished.set(leg.call_control_id, call.id ?? key);
      }
      if (call?.id) {
        for (const leg of legsOf(records, call.id)) {
          if (leg?.call_control_id) finished.set(leg.call_control_id, call.id);
        }
      }
    }
    if (key.startsWith("call:") && value && TERMINAL.has(value.state)) {
      for (const leg of legsOf(records, value.id)) {
        if (leg?.call_control_id) finished.set(leg.call_control_id, value.id);
      }
    }
  }
  return finished;
}

function nothingToFinishedCallButHangup(records, sentCommands) {
  const out = [];
  const finished = new Map();
  let sawMarker = false;
  for (const item of sentCommands ?? []) {
    if (item && item.kind === "finish") {
      sawMarker = true;
      for (const cid of item.controlIds ?? []) finished.set(cid, item.callId);
      continue;
    }
    if (!item || item.kind !== "telnyx" || item.method !== "POST") continue;
    const targets = [];
    if (item.callControlId) targets.push(item.callControlId);
    const body = item.body ?? {};
    if (typeof body.call_control_id === "string") targets.push(body.call_control_id);
    if (Array.isArray(body.call_control_ids)) targets.push(...body.call_control_ids);
    const action = item.action ?? "";
    for (const target of targets) {
      if (!finished.has(target)) continue;
      // A hang-up and the recording stop it triggers are the only commands
      // still allowed to reach a finished call; Telnyx answers the stop with
      // 90018 (already ended) and the Center counts that as done.
      if (action === "hangup" || action === "record_stop") continue;
      out.push(`call ${finished.get(target)} finished but got ${action || item.path}`);
    }
  }
  if (!sawMarker) {
    const derived = finishedControlIds(records);
    for (const item of sentCommands ?? []) {
      if (!item || item.kind !== "telnyx" || item.method !== "POST") continue;
      const action = item.action ?? "";
      if (action === "hangup" || action === "record_stop") continue;
      const targets = [];
      if (item.callControlId) targets.push(item.callControlId);
      const body = item.body ?? {};
      if (typeof body.call_control_id === "string") targets.push(body.call_control_id);
      if (Array.isArray(body.call_control_ids)) targets.push(...body.call_control_ids);
      for (const target of targets) {
        if (!derived.has(target)) continue;
        out.push(`call ${derived.get(target)} finished but got ${action || item.path}`);
      }
    }
  }
  return out;
}

function waitingHasDeadline(records) {
  const out = [];
  const deadlines = callDeadlines(records, Date.now());
  for (const call of liveCalls(records)) {
    if (!WAITING.has(call.state)) continue;
    if (!deadlines.some((deadline) => deadline.callId === call.id)) {
      out.push(`waiting call ${call.id} (${call.state}) has no deadline`);
    }
  }
  return out;
}

// With transfers off no transfer or supervision state may appear anywhere,
// and no relay body may grant listen or coach.
function transfersOffKeepsTransferStateEmpty(records, sentCommands, switches) {
  if (switches?.transfers) return [];
  const out = [];
  for (const call of liveCalls(records)) {
    if (call.transfer) out.push(`call ${call.id} has a transfer while transfers are off`);
    if (call.joining) out.push(`call ${call.id} has a joining part while transfers are off`);
    if ((call.listen ?? []).length) {
      out.push(`call ${call.id} has listeners ${call.listen.join(", ")} while transfers are off`);
    }
    if ((call.coach ?? []).length) {
      out.push(`call ${call.id} has coaches while transfers are off`);
    }
    if ((call.present_agents ?? []).length) {
      out.push(`call ${call.id} has present agents ${call.present_agents.join(", ")} while transfers are off`);
    }
  }
  for (const item of relayBodies(sentCommands)) {
    const body = item.body;
    for (const field of ["consult", "listen", "coach"]) {
      if (Array.isArray(body[field]) && body[field].length > 0) {
        out.push(`room ${item.room} relay body carries ${field} while transfers are off`);
      }
    }
  }
  return out;
}

// With busy lines off the live rules hold: closing a line or lowering its
// limit never refuses a caller, waiting key 4 never creates a callback and
// typed digits are not collected.
function busyLinesOffKeepsLiveLineRules(records, sentCommands, switches) {
  if (switches?.busyLines !== false) return [];
  const out = [];
  for (const call of liveCalls(records)) {
    if (call.line_result === "line_closed" || call.line_result === "line_full") {
      out.push(`call ${call.id} was refused with ${call.line_result} while busy lines are off`);
    }
    if (call.typed_mode) {
      out.push(`call ${call.id} collected typed digits while busy lines are off`);
    }
  }
  for (const [key, callback] of Object.entries(records ?? {})) {
    if (!key.startsWith("callback:") || !callback) continue;
    if (callback.source === "caller_id") {
      out.push(`callback ${callback.id} came from waiting key 4 while busy lines are off`);
    }
  }
  return out;
}

const RULES = [
  ["one owner per call", oneOwnerPerCall],
  ["no agent with two calls", oneCallPerAgent],
  ["nobody Busy without a call", busyHasCall],
  ["hold means no staff in the caller's relay body", holdSilencesStaff],
  ["the caller never hears consult or coach", callerNeverHearsConsultOrCoach],
  ["no command_id sent twice unless first timed out or 5xx", noDuplicateCommandId],
  ["nothing sent to a finished call but a hang-up", nothingToFinishedCallButHangup],
  ["every waiting caller has a deadline", waitingHasDeadline],
  ["transfers off keeps transfer and supervision state empty", transfersOffKeepsTransferStateEmpty],
  ["busy lines off keeps live line rules", busyLinesOffKeepsLiveLineRules],
];

export function check(records, sentCommands, switches = featureSwitches()) {
  const violations = [];
  for (const [name, rule] of RULES) {
    for (const message of rule(records, sentCommands, switches)) {
      violations.push(`${name}: ${message}`);
    }
  }
  return violations;
}

export { RULES };
