// One staff-state calculation over Center records, shared by questions and
// access checks. A live call, an offered call or wrap-up protects a sign-in
// from locking and lets a revoked or expired person finish that one call.

function callDerivedStaff(records, staffId) {
  let offered = false;
  let liveCall = false;
  let wrapUp = false;
  if (!staffId) return { offered, liveCall, wrapUp };
  for (const [key, call] of Object.entries(records)) {
    if (!key.startsWith("call:") || !call || typeof call !== "object") continue;
    const mine =
      call.agent_id === staffId ||
      (call.state === "queued" && call.offered_agent_id === staffId);
    if (!mine) continue;
    if (call.state === "agent_ringing" || call.state === "agent_answered") offered = true;
    if (
      [
        "initiating",
        "agent_ringing",
        "agent_answered",
        "customer_dialing",
        "bridged",
        "held",
        "transferring",
      ].includes(call.state)
    ) {
      liveCall = true;
    }
    if (
      ["ended", "transferred"].includes(call.state) &&
      !call.disposition &&
      (call.state === "transferred" || Boolean(call.connected_at))
    ) {
      wrapUp = true;
    }
  }
  return { offered, liveCall, wrapUp };
}

export function staffStateFromRecords(records, person, override = null) {
  const all = records && typeof records === "object" ? records : {};
  const staffId = person?.staff_id;
  const overrideRow =
    override ||
    (staffId && all[`access:staff:${staffId}`] && typeof all[`access:staff:${staffId}`] === "object"
      ? all[`access:staff:${staffId}`]
      : {});
  const agent = staffId ? all[`agent:${staffId}`] ?? null : null;
  const derived = callDerivedStaff(all, staffId);
  const liveCall = Boolean(overrideRow.liveCall ?? overrideRow.on_call ?? derived.liveCall);
  const wrapUp = Boolean(overrideRow.wrapUp ?? derived.wrapUp);
  const offered = Boolean(overrideRow.offered ?? derived.offered);
  return {
    status: overrideRow.status || agent?.status || "Away",
    offered,
    liveCall,
    wrapUp,
    finishingCall: Boolean(overrideRow.finishingCall ?? (liveCall || wrapUp)),
    on_call: overrideRow.on_call ?? (liveCall ? "inbound" : null),
  };
}
