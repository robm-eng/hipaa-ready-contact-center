// One person press, answered inside the Center: who is signed in, what they
// may do, who acts, one saved turn, and the state that answers it. No fetch,
// no cookies: the site only passes the verified session id or legacy viewer.
import {
  actionDenial,
  checkPersonViewer,
  effectiveAgentId,
  personViewer,
  withViewer,
} from "../viewer-rules.mjs";
import { normalizePhoneInput } from "../phone.mjs";
import { destinationCheck } from "../routing.mjs";
import { isTestNumber } from "../test-mode.mjs";
import { TRANSFERS_OFF_MESSAGE } from "../refusal-messages.mjs";
import { sessionRecord } from "./questions.mjs";

function actorOf(viewer) {
  if (!viewer) return null;
  return {
    id: viewer.id ?? null,
    role: viewer.role ?? null,
    agentId: viewer.agentId ?? null,
    kind: viewer.kind ?? null,
  };
}

function failure(status, code, message, agentId = null, actor = null) {
  return {
    ok: false,
    status,
    code: typeof code === "string" && code ? code : null,
    message: message || "Request failed",
    result: null,
    state: null,
    agentId: agentId ?? null,
    actor,
  };
}

function withAgentId(event, agentId) {
  if (!event || typeof event !== "object" || Array.isArray(event)) return event;
  const next = { ...event };
  if (Object.prototype.hasOwnProperty.call(next, "agentId") || agentId) {
    next.agentId = agentId;
  }
  if (next.input && typeof next.input === "object" && !Array.isArray(next.input)) {
    if (Object.prototype.hasOwnProperty.call(next.input, "agentId")) {
      next.input = { ...next.input, agentId };
    }
  }
  if (next.type === "call.startOutbound") {
    next.input = { ...(next.input ?? {}), agentId };
  }
  return next;
}

function queuesFrom(records) {
  return Object.entries(records)
    .filter(([key, value]) => key.startsWith("queue:") && value && typeof value === "object")
    .map(([, value]) => value);
}

function callFrom(records, callId) {
  const id = String(callId ?? "");
  return records[`call:${id}`] ?? records[`history:${id}`]?.call ?? null;
}

function refusal(code) {
  return Object.assign(new Error(code), { status: 409, code });
}

function transferTarget(records, target) {
  if (!target || typeof target !== "object" || Array.isArray(target)) {
    throw refusal("not_ready");
  }
  if (target.kind === "agent") {
    const agentId = typeof target.id === "string" ? target.id.trim() : "";
    if (!agentId) throw refusal("not_ready");
    const agent = records[`agent:${agentId}`] ?? null;
    return {
      kind: "agent",
      id: agentId,
      label: agent?.display_name ?? agent?.name ?? target.label ?? agentId,
    };
  }
  if (target.kind === "line") {
    const lineId = typeof target.id === "string" ? target.id.trim() : "";
    if (!lineId) throw refusal("not_ready");
    const line = records[`queue:${lineId}`] ?? null;
    return { kind: "line", id: lineId, label: line?.name ?? target.label ?? lineId };
  }
  if (target.kind === "outside") {
    const number = normalizePhoneInput(target.number ?? target.id);
    if (!/^\+[1-9]\d{7,14}$/.test(number)) throw refusal("invalid_number");
    // Check the number before a transfer starts: a refused dial later would
    // leave the caller already moved off the line for a call that never rings.
    const mode = records?.settings?.mode ?? "demo";
    const check = destinationCheck(number, { mode });
    if (!check.ok) {
      const code =
        check.code === "DESTINATION_BLOCKED" && isTestNumber(number)
          ? "DESTINATION_AI_TEST"
          : check.code;
      throw refusal(code);
    }
    return { kind: "outside", id: number, label: target.label ?? "outside" };
  }
  throw refusal("not_ready");
}

// Synchronous, memory-only checks of the request shape before the one saved
// turn: event, ids, targets, and disposed calls. Who may act runs inside the
// turn through ACCESS_RULES. Any failure is thrown with a status so press()
// turns it into the same refused reply.
function checkBeforeSubmit(records, agentId, event, historyCall = null) {
  if (!event || typeof event !== "object") {
    throw Object.assign(new Error("Unknown call action"), { status: 400 });
  }
  const type = String(event.type ?? "");
  if (type === "records.clear") {
    throw Object.assign(new Error("Record clear is internal to the Center."), {
      status: 403,
      code: "RECORDS_CLEAR_INTERNAL_ONLY",
    });
  }
  const callId = event.callId ?? event.input?.callId ?? null;
  if (type === "callbacks:create") {
    const queues = queuesFrom(records);
    const lineId = String(event.lineId ?? "").trim() || queues[0]?.id || "";
    if (!lineId || !queues.some((line) => line.id === lineId)) {
      throw Object.assign(new Error("Unknown line"), { status: 400 });
    }
    event.lineId = lineId;
    return;
  }
  if (type === "agent.status" || type === "call.setAgentEndpoint") {
    if (!agentId) throw Object.assign(new Error("agentId is required"), { status: 400 });
    if (!records[`agent:${agentId}`]) {
      throw Object.assign(new Error("Unknown agent"), { status: 404 });
    }
    return;
  }
  if (type === "draft.save" || type === "draft.delete") {
    const call = callFrom(records, callId);
    if (!call) {
      if (historyCall?.disposition) {
        throw Object.assign(new Error("This call is already finished."), {
          status: 409,
          code: "CALL_DISPOSED",
        });
      }
      throw Object.assign(new Error("Unknown call"), { status: 404 });
    }
    if (call.disposition) {
      throw Object.assign(new Error("This call is already finished."), {
        status: 409,
        code: "CALL_DISPOSED",
      });
    }
    if (!agentId) throw Object.assign(new Error("An agent is required."), { status: 400 });
    return;
  }
  if (type === "callbacks:unknown") {
    throw Object.assign(new Error("Unknown callback action"), { status: 400 });
  }
  if (type.startsWith("callbacks:")) {
    const callbackId = String(event.callbackId ?? "").trim();
    if (!callbackId) throw Object.assign(new Error("callbackId is required"), { status: 400 });
    event.callbackId = callbackId;
    const callback = records[`callback:${callbackId}`] ?? null;
    if (!callback) throw Object.assign(new Error("Unknown callback"), { status: 404 });
    if (
      (type === "callbacks:claim" || type === "callbacks:decline" || type === "callbacks:retry") &&
      !agentId
    ) {
      throw Object.assign(new Error("agentId is required"), { status: 400 });
    }
    return;
  }
  if (type.startsWith("transfer.")) {
    const call = records[`call:${String(callId ?? "")}`] ?? null;
    if (!call) throw Object.assign(new Error("Unknown call"), { status: 404 });
    if (!agentId) {
      throw Object.assign(new Error("This account is not linked to a staff member."), {
        status: 403,
        code: "FORBIDDEN",
      });
    }
    if (type === "transfer.start") {
      event.target = transferTarget(records, event.target);
    }
    if (type === "transfer.bringIn") {
      const targetId = typeof event.targetId === "string" ? event.targetId.trim() : "";
      if (!targetId) throw refusal("not_ready");
      event.targetId = targetId;
    }
    if (event.transferId === undefined || event.transferId === null) {
      event.transferId = call.transfer?.id ?? null;
    }
    return;
  }
  if (callId) {
    const call = records[`call:${String(callId)}`] ?? null;
    if (!call) throw Object.assign(new Error("Unknown call"), { status: 404 });
    if (type === "call.answerQueued" || type === "call.rejectQueued") {
      return;
    }
    return;
  }
}

const STATE_BYTES_LIMIT = 60 * 1024;
const STATE_BUILD_MS_LIMIT = 5;

function eventMs() {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

// Cheap size guess before building the whole state: enough calls, legs, staff
// or callbacks and the changed part answers without ever building all of it.
function stateEstimate(records) {
  let calls = 0;
  let legs = 0;
  let agents = 0;
  let callbacks = 0;
  for (const key in records) {
    if (!Object.prototype.hasOwnProperty.call(records, key)) continue;
    if (key.startsWith("call:")) calls += 1;
    else if (key.startsWith("leg:")) legs += 1;
    else if (key.startsWith("agent:")) agents += 1;
    else if (key.startsWith("callback:")) callbacks += 1;
  }
  return 4096 + calls * 850 + legs * 260 + agents * 400 + callbacks * 420;
}

function stateBytes(state) {
  try {
    const text = JSON.stringify(state) ?? "";
    return typeof TextEncoder !== "undefined"
      ? new TextEncoder().encode(text).length
      : Buffer.byteLength(text);
  } catch {
    return 0;
  }
}

async function pressPartState(ctx, viewer, payload, result, agentId) {
  try {
    return await ctx.answerQuestion(ctx, "pressPart", {
      viewer,
      payload,
      result,
      agentId,
    });
  } catch {
    return null;
  }
}

// Raw Center records for read-only checks; the in-process Center avoids
// cloning every record for each press, other centers fall back to read().
function recordsOf(center) {
  if (center && typeof center.records === "function") return center.records() ?? {};
  return center?.read?.() ?? {};
}

function decisionOf(answer, extra = {}) {
  return {
    answer,
    stateKind: null,
    viewer: null,
    payload: null,
    stateResult: null,
    ...extra,
  };
}

// The saved turn and its verdict only: who is acting, one submit, and refusals.
// Building the view that answers the press belongs to the caller (the site
// copy builds it from its own records after applying the saved changes).
export async function decidePress(ctx, args = {}) {
  const {
    sessionId,
    viewer: givenViewer,
    action,
    agentId: requestedAgentId = null,
    event,
    pressId: givenPressId = null,
  } = args ?? {};
  let records = recordsOf(ctx.center);
  let viewer = givenViewer ?? null;
  if (sessionId) {
    const found = sessionRecord(records, sessionId);
    if (!found) return decisionOf(failure(401, "SIGNED_OUT", "Sign in again."));
    const check = checkPersonViewer({
      person: found.person,
      session: found.session,
      staff: found.staff,
      now: typeof ctx.clock === "function" ? Number(ctx.clock()) : Date.now(),
    });
    if (!check.ok) return decisionOf(failure(check.status, check.code, check.message));
    viewer = personViewer(found.person, found.session, check.staff ?? found.staff, {
      permissions: found.permissions,
      role_name: found.role_name,
    });
  }
  if (!viewer) return decisionOf(failure(401, "SIGNED_OUT", "Sign in to continue."));
  const actor = actorOf(viewer);
  if (action) {
    const denial = actionDenial(viewer, action, typeof ctx.clock === "function" ? Number(ctx.clock()) : Date.now());
    if (denial) {
      return decisionOf(failure(denial.status, denial.code, denial.message, null, actor), {
        viewer,
      });
    }
  }
  let agentId = null;
  let payload = event;
  let historyCall = null;
  if (
    (event?.type === "draft.save" || event?.type === "draft.delete") &&
    event?.callId &&
    !callFrom(records, event.callId) &&
    ctx.historyStore?.read
  ) {
    try {
      const stored = await ctx.historyStore.read([String(event.callId)]);
      historyCall = stored?.[0]?.call ?? null;
    } catch {
      historyCall = null;
    }
    records = recordsOf(ctx.center);
  }
  try {
    agentId = effectiveAgentId(viewer, requestedAgentId);
    payload = withAgentId(event, agentId);
    checkBeforeSubmit(records, agentId, payload, historyCall);
  } catch (error) {
    const status = Number.isInteger(error?.status) ? error.status : 500;
    const refused = failure(
      status,
      error?.code,
      error?.message,
      agentId ?? requestedAgentId,
      actor,
    );
    return decisionOf(refused, {
      stateKind: status === 409 ? "pressPart" : null,
      viewer,
      payload,
      agentId: agentId ?? requestedAgentId,
      stateResult: null,
    });
  }
  const offerCall =
    payload?.type === "call.answerQueued" ? callFrom(records, payload.callId) : null;
  const browserOffer = Boolean(
    offerCall &&
      (offerCall.staff_audio === "browser" || records?.settings?.softphone),
  );
  const held = browserOffer && typeof ctx.center.submitHeld === "function";
  let pressId = null;
  if (held) {
    pressId = String(
      givenPressId ||
        payload?.pressId ||
        payload?.id ||
        `press_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
    );
    payload = { ...payload, id: pressId };
  }
  let result;
  let commandIds = [];
  let turn = null;
  try {
    if (held) turn = await ctx.center.submitHeld(withViewer(viewer, payload), pressId);
    else turn = await ctx.center.submit(withViewer(viewer, payload));
    result = turn?.result ?? null;
    commandIds = Array.isArray(turn?.commandIds) ? turn.commandIds : [];
  } catch (error) {
    const status = Number.isInteger(error?.status) ? error.status : 500;
    const refused = failure(status, error?.code, error?.message, agentId, actor);
    return decisionOf(refused, {
      stateKind: status === 409 ? "pressPart" : null,
      viewer,
      payload,
      agentId,
      stateResult: null,
    });
  }
  if (result && typeof result === "object" && result.ok === false) {
    if (result.denied === true && result.reason === "not_own") {
      const transfer = typeof payload?.type === "string" && payload.type.startsWith("transfer.");
      if (!transfer || result.forbidden === true) {
        return decisionOf(
          failure(
            403,
            "FORBIDDEN",
            "Agents can only control their own calls.",
            agentId,
            actor,
          ),
          { viewer, payload, agentId },
        );
      }
    }
    let code = "stale";
    if (typeof result.error === "string" && result.error) {
      code = result.error;
    } else if (result.denied && result.reason === "not_own") {
      if (payload?.type === "transfer.answer" || payload?.type === "transfer.decline") {
        code = "stale";
      } else if (payload?.type === "transfer.saveOutcome") {
        const call = records[`call:${String(payload.callId ?? "")}`] ?? null;
        const part = Array.isArray(call?.parts)
          ? call.parts.find((row) => row && row.id === payload.partId)
          : null;
        code = part ? "not_owner" : "stale";
      } else {
        code = "not_owner";
      }
    }
    const message = code === "transfers_off" ? TRANSFERS_OFF_MESSAGE : code;
    const refused = failure(409, code, message, agentId, actor);
    return decisionOf(refused, {
      stateKind: "pressPart",
      viewer,
      payload,
      agentId,
      stateResult: result,
    });
  }
  return decisionOf(
    {
      ok: true,
      status: 200,
      code: null,
      message: null,
      result,
      state: null,
      agentId,
      actor,
      commandIds,
      ...(turn?.unsaved
        ? {
            unsaved: true,
            pressId: turn.pressId,
            press: { pressId: turn.pressId, event: payload },
            changed: turn.changed ?? {},
          }
        : {}),
    },
    { stateKind: "full", viewer, payload, agentId, stateResult: result },
  );
}

async function buildPressState(ctx, viewer, payload, result, agentId, limitsArg = null) {
  try {
    const limits = limitsArg ?? {};
    const bytesLimit = Number.isFinite(limits.bytes) ? limits.bytes : STATE_BYTES_LIMIT;
    const msLimit = Number.isFinite(limits.ms) ? limits.ms : STATE_BUILD_MS_LIMIT;
    const estimate = stateEstimate(recordsOf(ctx.center));
    if (estimate > bytesLimit || estimate / 7000 > msLimit) {
      return await ctx.answerQuestion(ctx, "pressPart", {
        viewer,
        payload,
        result,
        agentId,
      });
    }
    const startedAt = eventMs();
    let state = await ctx.answerQuestion(ctx, "state", { viewer });
    const buildMs = eventMs() - startedAt;
    if (stateBytes(state) > bytesLimit || buildMs > msLimit) {
      state = await ctx.answerQuestion(ctx, "pressPart", {
        viewer,
        payload,
        result,
        agentId,
      });
    }
    return state;
  } catch {
    // The save already happened; answer ok without a state rather than failed.
    return null;
  }
}

// Builds the press reply over the saved records with only this press's held
// changed records laid over them. The overlay lives in a throwaway center view
// so the shared saved copy, its version, and every other page never see the
// unsaved press. The answer carries the reminder marker so the page keeps the
// press result until a newer version arrives, a notice says it was not saved,
// or 5 s pass.
function withHeldOverlay(ctx, held) {
  if (!held || typeof held !== "object" || Object.keys(held).length === 0) return ctx;
  const center = ctx.center ?? {};
  const base =
    typeof center.savedRecords === "function"
      ? center.savedRecords() ?? {}
      : typeof center.records === "function"
        ? center.records() ?? {}
        : center.read?.() ?? {};
  const records = { ...base };
  for (const [key, value] of Object.entries(held)) {
    if (value === null || value === undefined) delete records[key];
    else records[key] = value;
  }
  const overlay = {
    get version() {
      return center.version;
    },
    read: () => records,
    records: () => records,
    submit: typeof center.submit === "function" ? center.submit.bind(center) : async () => ({}),
    subscribe: typeof center.subscribe === "function" ? center.subscribe.bind(center) : () => () => {},
  };
  return { ...ctx, center: overlay };
}

function markHeldPress(state, answer) {
  if (!state || typeof state !== "object" || Array.isArray(state)) return state;
  if (!answer?.unsaved || !answer?.pressId) return state;
  const version = Number(state.version);
  return {
    ...state,
    heldPress: {
      pressId: String(answer.pressId),
      version: Number.isFinite(version) ? version : Number(Number(answer.version) || 0),
    },
  };
}

export async function applyPressState(ctx, decision, limits = null) {
  const { answer, stateKind, viewer, payload, stateResult } = decision ?? {};
  if (!answer || typeof answer !== "object") return answer;
  const held = answer.changed ?? answer.held;
  delete answer.changed;
  delete answer.held;
  const replyCtx = withHeldOverlay(ctx, held);
  if (stateKind === "pressPart") {
    answer.state = markHeldPress(
      await pressPartState(
        replyCtx,
        viewer,
        payload,
        stateResult ?? null,
        answer.agentId,
      ),
      answer,
    );
    return answer;
  }
  if (stateKind === "full") {
    answer.state = markHeldPress(
      await buildPressState(
        replyCtx,
        viewer,
        payload,
        answer.result,
        answer.agentId,
        limits,
      ),
      answer,
    );
  }
  return answer;
}

export async function press(ctx, args = {}) {
  const decision = await decidePress(ctx, args);
  return applyPressState(ctx, decision, args?.limits ?? null);
}
