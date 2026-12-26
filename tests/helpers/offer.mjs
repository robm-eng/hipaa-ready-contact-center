// Test driver for the lines tick and offer pass that Center's tickPlan runs.
// Runs the pure lines tick over the engine records, chooses offers, applies
// them through the engine, and returns every command the turn would send.
import * as lines from "../../lib/lines.mjs";
import { withLines } from "../../lib/center/lines.mjs";
import { lineOffers, applyLineOffers } from "../../lib/center/lines.mjs";

// Create a callback the way Center's callbacks:create event does.
export function createCallback(
  engine,
  { phone, name, reason, lineId = "q_intake", source = "staff", now = Date.now() },
) {
  withLines(engine, lines.requestCallback, {
    phone, name, reason, lineId, source, now,
  });
  const key = String(phone).replace(/\D/g, "").slice(-10);
  const callback = engine.snapshot().callbacks.find(
    (item) => String(item.phone).replace(/\D/g, "").slice(-10) === key,
  );
  return { callback };
}

// Route an IVR call onto a line the way Center's routeMenuChoice does.
export function routeToLine(engine, callId, lineId, now = Date.now()) {
  return withLines(
    engine,
    (state, args) => lines.onRouteToLine(state, args),
    { callId, lineId, now },
  );
}

export function offerWaiting(engine, now = Date.now()) {
  const ticked = withLines(
    engine,
    (state, args) => lines.tick(state, args.now),
    { now },
  );
  const commands = [...(ticked.commands ?? [])];
  commands.push(...applyLineOffers(engine, lineOffers(engine, now), now));
  return commands;
}
