import { logger } from "../logger.mjs";
import { drainSender } from "./drain.mjs";

// Demo mode has no Telnyx. A saved command that the executor simulated still
// has to advance the call the way Telnyx webhooks would: attach demo control
// ids, answer the agent leg, answer the customer leg, bridge, start streams.
// Each step is a normal Center event, so it is saved and wakes the sender the
// same way a real webhook does.
function schedule(app, command, ms, run) {
  const key = `${command.sessionId}:${command.type}:${command.role ?? ""}`;
  const timers = app.demoTimers;
  const previous = timers.get(key);
  if (previous) clearTimeout(previous);
  const timer = setTimeout(() => {
    timers.delete(key);
    Promise.resolve()
      .then(run)
      .catch((error) => logger.error("demo_step_failed", { message: error?.message || "failed" }));
  }, ms);
  timers.set(key, timer);
}

function clearSession(app, sessionId) {
  if (!sessionId) return;
  for (const [key, timer] of app.demoTimers) {
    if (String(key).startsWith(`${sessionId}:`)) {
      clearTimeout(timer);
      app.demoTimers.delete(key);
    }
  }
}

export function clearCenterDemoTimers(app) {
  if (!app?.demoTimers) return;
  for (const timer of app.demoTimers.values()) clearTimeout(timer);
  app.demoTimers.clear();
}

async function submitStep(app, event) {
  await app.submit({ ...event, internal: true });
  if (!app.sender.running) await drainSender(app);
}

export function clearCenterDemoTimersForSession(app, sessionId) {
  clearSession(app, sessionId);
}

export async function scheduleCenterDemo(app, row, outcome) {
  if (!app || row?.kind !== "command" || outcome?.simulated !== true) return;
  const command = row.params ?? {};
  const type = command.type;
  const sessionId = command.sessionId;
  if (!sessionId) return;
  if (type === "hangup") {
    clearSession(app, sessionId);
    return;
  }
  if (type === "dial" && command.role === "agent") {
    const callControlId = `demo-agent-${sessionId}`;
    await app.submit({
      type: "call.attachControlId",
      sessionId,
      role: "agent",
      callControlId,
      internal: true,
    });
    schedule(app, command, 700, () =>
      submitStep(app, {
        type: "call.onAgentAnswered",
        sessionId,
        callControlId,
      }),
    );
    return;
  }
  if (type === "dial" && command.role === "customer") {
    const callControlId = `demo-customer-${sessionId}`;
    await app.submit({
      type: "call.attachControlId",
      sessionId,
      role: "customer",
      callControlId,
      internal: true,
    });
    schedule(app, command, 800, () =>
      submitStep(app, {
        type: "call.onCustomerAnswered",
        sessionId,
        callControlId,
      }),
    );
    return;
  }
  if (type === "dial" && command.role === "consult") {
    const callControlId = `demo-consult-${sessionId}`;
    await app.submit({
      type: "call.attachControlId",
      sessionId,
      role: "consult",
      callControlId,
      internal: true,
    });
    schedule(app, command, 700, () =>
      submitStep(app, {
        type: "call.onConsultAnswered",
        sessionId,
        callControlId,
      }),
    );
    return;
  }
  if (type === "bridge") {
    schedule(app, command, 250, () =>
      submitStep(app, { type: "call.onBridged", sessionId }),
    );
    return;
  }
  if (type === "stream_start") {
    schedule(app, command, 150, () =>
      submitStep(app, { type: "call.onStreamStarted", callId: sessionId }),
    );
  }
}
