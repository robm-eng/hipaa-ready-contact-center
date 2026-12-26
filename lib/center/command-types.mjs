// One table of saved outbox command names, shared by enqueue (outbox.mjs),
// execute (execute.mjs) and Telnyx dispatch (telnyx-commands.mjs). A name
// that is not here is rejected loudly, logged, and fails its row at once.
import { logger } from "../logger.mjs";

export const COMMAND_TYPES = Object.freeze({
  answer: Object.freeze({ kind: "telnyx" }),
  bridge: Object.freeze({ kind: "telnyx" }),
  // Dial (and a transfer's outside dial) stays at-most-once on purpose: Telnyx's reliability page says not to repeat a timed-out POST that places a call.
  dial: Object.freeze({ kind: "telnyx", atMostOnce: true }),
  dtmf: Object.freeze({ kind: "telnyx" }),
  gather: Object.freeze({ kind: "telnyx" }),
  gather_stop: Object.freeze({ kind: "telnyx" }),
  hangup: Object.freeze({ kind: "telnyx" }),
  hold: Object.freeze({ kind: "telnyx" }),
  join_conference: Object.freeze({ kind: "telnyx" }),
  mute: Object.freeze({ kind: "telnyx" }),
  playback_stop: Object.freeze({ kind: "telnyx" }),
  record_pause: Object.freeze({ kind: "telnyx" }),
  record_resume: Object.freeze({ kind: "telnyx" }),
  record_start: Object.freeze({ kind: "telnyx" }),
  record_stop: Object.freeze({ kind: "telnyx" }),
  speak: Object.freeze({ kind: "telnyx" }),
  stream_start: Object.freeze({ kind: "telnyx" }),
  stream_stop: Object.freeze({ kind: "telnyx" }),
  unhold: Object.freeze({ kind: "telnyx" }),
  unmute: Object.freeze({ kind: "telnyx" }),
  pushAccess: Object.freeze({ kind: "local" }),
});

export function commandInfo(type) {
  if (typeof type !== "string") return null;
  return Object.prototype.hasOwnProperty.call(COMMAND_TYPES, type) ? COMMAND_TYPES[type] : null;
}

export function commandTypeKind(type) {
  return commandInfo(type)?.kind ?? null;
}

export function commandIsAtMostOnce(type) {
  return commandInfo(type)?.atMostOnce === true;
}

export function unknownCommandError(type) {
  const error = new Error(`unknown command type: ${String(type)}`);
  error.code = "CENTER_UNKNOWN_COMMAND";
  error.status = 500;
  error.terminal = true;
  error.command = typeof type === "string" ? type : null;
  return error;
}

export function assertCommandType(type, { source = "outbox", kind = null } = {}) {
  const info = commandInfo(type);
  if (!info) {
    logger.error("unknown_command_type", { source, type: String(type) });
    throw unknownCommandError(type);
  }
  if (kind && info.kind !== kind) {
    logger.error("wrong_command_handler", {
      source,
      type: String(type),
      expected: info.kind,
    });
    const error = new Error(`${String(type)} is handled by ${info.kind}, not ${kind}`);
    error.code = "CENTER_WRONG_COMMAND_HANDLER";
    error.status = 500;
    error.terminal = true;
    error.command = type;
    throw error;
  }
  return info;
}
