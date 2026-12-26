import { runEnginePlan, lineOffers, applyLineOffers } from "./lines.mjs";

const STALE_MS = 60000;
// A released tab keeps its claim for a short grace so another tab opening
// during a reload cannot steal the call; after the grace it is stale.
const RELEASE_GRACE_MS = 5000;
const MIC_VALUES = new Set(["granted", "denied", "prompt", "none"]);

function httpError(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}

function offerSignature(engine) {
  return JSON.stringify(
    engine.snapshot({ liveOnly: true }).calls.map((call) => [
      call.id,
      call.state,
      call.agent_id ?? null,
      call.offered_agent_id ?? null,
    ]),
  );
}

export function presencePlan(state, event, now) {
  const id = String(event.agentId ?? "").trim();
  if (!id) throw httpError(403, "NO_AGENT", "This account is not linked to a staff member.");
  const cleanTab = String(event.tab ?? "").trim();
  if (!cleanTab || cleanTab.length > 120) throw httpError(400, "INVALID_TAB", "Tab id is required.");
  const isRelease = event.release === true;
  if (!isRelease && typeof event.ready !== "boolean") {
    throw httpError(400, "INVALID_READY", "Ready must be true or false.");
  }
  const effectiveReady = event.ready === true;
  const cleanMic = String(event.mic ?? "none");
  if (!MIC_VALUES.has(cleanMic)) {
    throw httpError(400, "INVALID_MIC", "Microphone state is not valid.");
  }
  const cleanEpoch =
    typeof event.epoch === "string" && event.epoch.trim() ? event.epoch.trim().slice(0, 120) : null;
  const cleanSeq = Number.isInteger(event.seq) && event.seq >= 0 ? event.seq : null;
  const takeover = event.takeover === true;
  let pendingCommands = [];
  return runEnginePlan(state, now, "app.presence", event, (engine) => {
    if (!engine.snapshot({ liveOnly: true }).agents.some((agent) => agent.id === id)) {
      throw httpError(404, "UNKNOWN_AGENT", "Unknown staff member.");
    }
    const existing =
      typeof engine.getBrowserPresence === "function" ? engine.getBrowserPresence(id) : null;
    if (
      existing &&
      cleanEpoch &&
      existing.epoch === cleanEpoch &&
      cleanSeq !== null &&
      Number.isInteger(existing.seq) &&
      cleanSeq < existing.seq
    ) {
      const sameTab = !existing.tab || existing.tab === cleanTab;
      return sameTab ? { active: true } : { active: false, reason: "other_tab" };
    }
    if (isRelease) {
      if (!existing || existing.tab !== cleanTab) {
        return { active: false, reason: "other_tab" };
      }
      // A pagehide release from an earlier load of this tab (same tab id in
      // sessionStorage, older page epoch) must not wipe the reloaded page.
      if (cleanEpoch && existing.epoch && existing.epoch !== cleanEpoch) {
        return { active: true };
      }
      engine.setBrowserPresence(
        id,
        {
          tab: cleanTab,
          ready: false,
          mic: cleanMic,
          epoch: cleanEpoch,
          seq: cleanSeq,
          lastSeenMs: now - STALE_MS + RELEASE_GRACE_MS,
        },
        now,
      );
      return { active: true, released: true };
    }
    if (existing && existing.tab && existing.tab !== cleanTab && takeover !== true) {
      const seen = Number(existing.last_seen_ms);
      if (Number.isFinite(seen) && now - seen <= STALE_MS) {
        return { active: false, reason: "other_tab" };
      }
    }
    engine.setBrowserPresence(
      id,
      { tab: cleanTab, ready: effectiveReady, mic: cleanMic, epoch: cleanEpoch, seq: cleanSeq, lastSeenMs: now },
      now,
    );
    let changed = false;
    pendingCommands = [];
    if (engine.browserPresenceEligible(id, now)) {
      const before = offerSignature(engine);
      const offers = lineOffers(engine, now);
      if (offers.length) {
        pendingCommands = applyLineOffers(engine, offers, now);
        changed = offerSignature(engine) !== before;
      }
    }
    return { active: true, ...(changed ? { offered: true } : {}) };
  }, () => pendingCommands);
}

export function presencePlans() {
  return { "app.presence": presencePlan };
}
