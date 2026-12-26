// One production plan table for both the in-process app and the hosted Center
// actor. Every built-in plan is wrapped by guardedPlans with ACCESS_RULES so a
// hosted deployment cannot be open while the local app is guarded.
import { historyPlans } from "../history/plans.mjs";
import { callPlans } from "./calls.mjs";
import { draftsPlans } from "./drafts.mjs";
import { offerWaitingCalls, runEnginePlan } from "./lines.mjs";
import { menuPlans } from "./menus.mjs";
import { ACCESS_RULES, guardedPlans, peoplePlans } from "./people.mjs";
import { presencePlans } from "./presence.mjs";
import { retentionPlans } from "./retention.mjs";
import { settingsPlans } from "./settings.mjs";
import { supervisionPlans } from "./supervision.mjs";
import { webhookPlans } from "./webhooks.mjs";

export function appPlans() {
  return {
    "app.bootstrap": (state, event) => {
      if (Object.keys(state).length > 0) {
        return { changes: {}, commands: [], result: { imported: false } };
      }
      return { changes: event.records ?? {}, commands: [], result: { imported: true } };
    },
    "agent.status": (state, event, now) =>
      runEnginePlan(state, now, "agent.status", event, (engine) => {
        engine.clearAgentStatusNotice?.(event.agentId);
        return engine.setAgentStatus(event.agentId, event.status);
      }, (engine) => offerWaitingCalls(engine, now)),
    "call.unknown": () => {
      throw Object.assign(new Error("Unknown call action"), { status: 400 });
    },
  };
}

export function productionPlans(extra = {}, rules = {}) {
  const combinedRules = { ...ACCESS_RULES, ...(rules && typeof rules === "object" ? rules : {}) };
  const base = guardedPlans(
    {
      ...callPlans(),
      ...historyPlans(),
      ...presencePlans(),
      ...draftsPlans(),
      ...webhookPlans(),
      ...settingsPlans(),
      ...retentionPlans(),
      ...peoplePlans(),
      ...supervisionPlans(),
      ...menuPlans(),
      ...appPlans(),
    },
    combinedRules,
    { legacyWhenOff: true },
  );
  for (const [type, plan] of Object.entries(extra && typeof extra === "object" ? extra : {})) {
    base[type] = Object.hasOwn(combinedRules, type)
      ? guardedPlans({ [type]: plan }, combinedRules, { legacyWhenOff: true })[type]
      : plan;
  }
  return base;
}
