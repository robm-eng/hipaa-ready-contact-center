import { logger } from "../logger.mjs";
import { softphoneConfig, sendRelayControl } from "../softphone.mjs";
import { defaultEnv } from "../env-default.mjs";
import { httpError } from "./command-errors.mjs";
import { BROWSER_CALLING_NOT_SETUP_MESSAGE } from "../refusal-messages.mjs";
import { actorStub, waitActor } from "./edge/actor-calls.mjs";

function acceptedRelayReply(reply) {
  if (!reply || typeof reply !== "object") return false;
  if (Number(reply.status) < 200 || Number(reply.status) >= 300) return false;
  const body = reply.body;
  if (body && typeof body === "object" && body.ok === false) return false;
  return true;
}

// Hosted actors reach their room through the ROOMS binding, without a signed
// HTTP request or the relay secret. The room validates the body and version.
async function sendToRoomBinding(rooms, room, body) {
  const stub = actorStub(rooms, room);
  if (!stub || typeof stub.applyControl !== "function") {
    throw httpError(502, "RELAY_CONTROL_FAILED", "The phone system did not respond. Try again.");
  }
  let reply;
  try {
    reply = await waitActor({
      from: "sender",
      to: "room",
      stub,
      method: "applyControl",
      args: [body],
    });
  } catch {
    throw httpError(502, "RELAY_CONTROL_FAILED", "The phone system did not respond. Try again.");
  }
  if (!acceptedRelayReply(reply)) {
    throw httpError(502, "RELAY_CONTROL_FAILED", "The phone system did not respond. Try again.");
  }
  return reply;
}

// Sends one saved relay row: same body and v, no rebuilding.
export async function executeRelayCommand(row, deps = {}) {
  const env = deps.env ?? defaultEnv();
  const config = softphoneConfig(env);
  const send = deps.sendRelayControl ?? sendRelayControl;
  const rooms = deps.rooms ?? null;
  if (row.kind === "relay_control") {
    if (rooms) {
      await sendToRoomBinding(rooms, row.callId, row.body);
      return { relay: true, version: row.v };
    }
    if (!config.configured) {
      throw httpError(503, "SOFTPHONE_NOT_CONFIGURED", BROWSER_CALLING_NOT_SETUP_MESSAGE);
    }
    await send({ room: row.callId, body: row.body, env });
    return { relay: true, version: row.v };
  }
  const call = deps.call ?? null;
  if (
    call &&
    (call.relay_end_sent === true || call.state === "ended" || call.state === "transferred")
  ) {
    return { relayWarm: false, version: Number(call.relay_version) || 0 };
  }
  if (!rooms && !config.configured) return { relayWarm: false, version: row.v };
  try {
    if (rooms) await sendToRoomBinding(rooms, row.callId, row.body);
    else await send({ room: row.callId, body: row.body, env });
  } catch (error) {
    // Harmless: a warm room is only an optimization; Answer creates or
    // rejoins the room and opens talk on its own saved relay_control.
    logger.warn("relay_warm_failed", {
      sessionId: row.callId ?? null,
      status: error?.status ?? 0,
      code: error?.code ?? null,
    });
  }
  return { relayWarm: true, version: row.v };
}
