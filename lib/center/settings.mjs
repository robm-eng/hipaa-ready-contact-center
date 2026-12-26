import { runEnginePlan } from "./lines.mjs";
import { recordingPlans } from "./recording.mjs";

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

// Editable routing: routes, queues, dispositions, agents and safe settings.
// Applied as one saved engine turn so the Center owns the records.
function routingPlan(state, event, now) {
  const patch = event.patch ?? {};
  return runEnginePlan(state, now, "settings.routing", event, (engine) => {
    if (patch.route) engine.upsertRoute(patch.route);
    if (patch.removeRoute) engine.removeRoute(patch.removeRoute);
    if (patch.queue) engine.upsertQueue(patch.queue);
    if (patch.dispositions) engine.setDispositions(patch.dispositions);
    if (patch.agent) engine.upsertAgent(patch.agent);
    if (patch.settings) {
      const allowed = {};
      for (const key of [
        "retentionDays",
        "redactAfterDays",
        "autoRing",
        "requireAcceptance",
      ]) {
        if (patch.settings[key] !== undefined) allowed[key] = patch.settings[key];
      }
      engine.updateSettings(allowed);
    }
    return { ok: true };
  });
}

// Telnyx connection, caller ID, auto-ring and staff endpoint settings. The
// caller has already run the staff-phone guard before this turn.
function telnyxPlan(state, event, now) {
  return runEnginePlan(state, now, "settings.telnyx", event, (engine) => {
    const targetAgentId = event.agentId || "agt_maya";
    const snapshot = engine.snapshot({ liveOnly: true });
    if (!snapshot.agents.some((item) => item.id === targetAgentId)) {
      throw httpError(404, "Unknown agent");
    }
    engine.updateSettings({
      ...(event.next ?? {}),
      mode: event.mode,
      requireAcceptance: event.requireAcceptance,
    });
    const endpoint = event.next?.agentEndpoint;
    if (endpoint) {
      const type = String(endpoint).toLowerCase().startsWith("sip:") ? "sip" : "pstn";
      engine.setAgentEndpoint(targetAgentId, type, endpoint);
    }
    return { ok: true };
  });
}

// Branding lives in branding_settings SQL for display and in Center settings
// for the IVR greeting and hold message.
function brandingPlan(state, event, now) {
  return runEnginePlan(state, now, "settings.branding", event, (engine) => {
    engine.updateSettings({
      organizationName: event.organizationName,
      brandGreeting: event.brandGreeting ?? null,
    });
    return { ok: true };
  });
}

export function settingsPlans() {
  return {
    ...recordingPlans(),
    "settings.routing": routingPlan,
    "settings.telnyx": telnyxPlan,
    "settings.branding": brandingPlan,
  };
}
