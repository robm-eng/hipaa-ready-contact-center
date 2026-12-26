// Fictional data for the hidden lines preview. Names, numbers and reasons are
// made up and match the sample contacts; times are fixed so the design
// screens keep their exact clocks (12:10 waiting, 10:02 asked, 0:12 offer).

export const PREVIEW_NOW = Date.parse("2026-12-24T15:14:12.000Z");
export const PREVIEW_AGENT_ID = "agt_maya";
export const PREVIEW_LINE_ID = "q_triage";

const iso = (ms) => new Date(ms).toISOString();
const secAgo = (seconds, now) => iso(now - seconds * 1000);

const HOURS = {
  days: [1, 2, 3, 4, 5],
  open: "08:00",
  close: "18:00",
  timezone: "America/New_York",
};
const AFTER_HOURS =
  "Our office is closed. Press 1 to request a call back.";

function makeLine(id, name, skill) {
  return {
    id,
    name,
    skill,
    priority: 0,
    max_wait_seconds: 600,
    max_waiting: 20,
    overflow_queue_id: null,
    business_hours: { ...HOURS, days: [...HOURS.days] },
    after_hours_message: AFTER_HOURS,
  };
}

function makeCallback(id, overrides) {
  const waiting = overrides.waiting_since;
  return {
    id,
    phone: "",
    name: "Callback request",
    reason: "Callback requested",
    queue_id: null,
    line_id: null,
    skill: null,
    source: "caller_id",
    source_call_id: null,
    scheduled_at: null,
    status: "pending",
    call_id: null,
    agent_id: null,
    disposition: null,
    last_error: null,
    waiting_since: waiting,
    order_since: waiting,
    next_try_at: null,
    attempts: 0,
    asked_count: 1,
    claimed_at: null,
    offered_agent_id: null,
    offer_expires_at: null,
    skipped_agent_ids: [],
    skipped_until: null,
    created_at: waiting,
    updated_at: waiting,
    started_at: null,
    ended_at: null,
    ...overrides,
  };
}

function queuedCall(id, name, phone, lineId, skill, waitSeconds, now) {
  const since = secAgo(waitSeconds, now);
  return {
    id,
    state: "queued",
    caller_number: phone,
    caller_label: name,
    destination_number: "+13125550100",
    queue_id: lineId,
    line_id: lineId,
    skill,
    priority: 0,
    waiting_since: since,
    wait_entered_at: since,
    created_at: secAgo(waitSeconds + 5, now),
    last_offer_clip_at: null,
    last_clip_at: null,
    offered_agent_id: null,
    agent_id: null,
    typed_mode: null,
  };
}

export function makePreviewState({
  now = PREVIEW_NOW,
  mayaStatus = "Available",
  offerMaya = false,
  liveCall = false,
} = {}) {
  const lines = [
    makeLine("q_intake", "General Support", "intake"),
    makeLine("q_referral", "Billing", "referral"),
    makeLine("q_triage", "Tier 2 Triage", "triage"),
  ];

  const agents = [
    {
      id: PREVIEW_AGENT_ID,
      display_name: "Maya Chen",
      status: mayaStatus,
      signed_in: true,
      browser_present: true,
      active: true,
      skills: [
        { skill: "triage", proficiency: 10 },
        { skill: "intake", proficiency: 9 },
        { skill: "referral", proficiency: 6 },
      ],
      ready_since: secAgo(3600, now),
    },
    {
      id: "agt_luis",
      display_name: "Luis Ortega",
      status: "Available",
      signed_in: true,
      browser_present: true,
      active: true,
      skills: [{ skill: "intake", proficiency: 5 }],
      ready_since: secAgo(1800, now),
    },
    {
      id: "agt_priya",
      display_name: "Priya Shah",
      status: "Available",
      signed_in: true,
      browser_present: true,
      active: true,
      skills: [{ skill: "referral", proficiency: 9 }],
      ready_since: secAgo(1200, now),
    },
  ];

  const samWaiting = secAgo(730, now);
  const samOffer = offerMaya
    ? {
        offered_agent_id: PREVIEW_AGENT_ID,
        offer_expires_at: iso(now + 13000),
        updated_at: iso(now - 12000),
      }
    : {};
  const callbacks = [
    makeCallback("cb_sam", {
      phone: "+14155550183",
      name: "Sam Brooks",
      reason: "Active patient requesting nurse triage callback",
      queue_id: "q_triage",
      line_id: "q_triage",
      skill: "triage",
      asked_count: 2,
      waiting_since: samWaiting,
      order_since: samWaiting,
      created_at: samWaiting,
      updated_at: samWaiting,
      ...samOffer,
    }),
    makeCallback("cb_riley", {
      phone: "+14155550182",
      name: "Riley Nguyen",
      reason: "Physician office calling about a pending referral packet",
      queue_id: "q_referral",
      line_id: "q_referral",
      skill: "referral",
      source: "caller_typed",
      waiting_since: secAgo(195, now),
      order_since: secAgo(195, now),
    }),
    makeCallback("cb_jordan", {
      phone: "+14155550181",
      name: "Jordan Alvarez",
      reason: "New home-health intake after hospital discharge",
      queue_id: "q_intake",
      line_id: "q_intake",
      skill: "intake",
      status: "failed",
      attempts: 3,
      waiting_since: secAgo(140, now),
      order_since: null,
      last_error: "No answer after 3 tries",
    }),
    makeCallback("cb_closed_riley", {
      phone: "+14155550182",
      name: "Riley Nguyen",
      reason: "Physician office calling about a pending referral packet",
      queue_id: "q_referral",
      line_id: "q_referral",
      status: "completed",
      disposition: "Resolved",
      waiting_since: secAgo(4200, now),
      order_since: null,
      ended_at: secAgo(300, now),
    }),
    makeCallback("cb_closed_avery", {
      phone: "+14155550184",
      name: "Avery Patel",
      reason: "Question about a supply delivery",
      queue_id: "q_intake",
      line_id: "q_intake",
      status: "completed",
      disposition: "Resolved",
      waiting_since: secAgo(4800, now),
      order_since: null,
      ended_at: secAgo(600, now),
    }),
    makeCallback("cb_closed_casey", {
      phone: "+14155550185",
      name: "Casey Morgan",
      reason: "Scheduling question",
      queue_id: "q_triage",
      line_id: "q_triage",
      status: "cancelled",
      waiting_since: secAgo(5400, now),
      order_since: null,
      ended_at: secAgo(900, now),
    }),
  ];

  const calls = [
    queuedCall("call_jordan", "Jordan Alvarez", "+14155550181", "q_intake", "intake", 245, now),
    queuedCall("call_riley", "Riley Nguyen", "+14155550182", "q_referral", "referral", 160, now),
    // Same display name as the callback above, a different number so the
    // callback is not held back by this live call (lines.mjs blocks by number).
    queuedCall("call_sam", "Sam Brooks", "+14155550186", "q_intake", "intake", 75, now),
  ];

  if (liveCall) {
    calls.push({
      id: "call_live_sam",
      state: "bridged",
      caller_number: "+14155550183",
      caller_label: "Sam Brooks",
      destination_number: "+13125550100",
      queue_id: "q_intake",
      line_id: "q_intake",
      skill: "intake",
      priority: 0,
      agent_id: "agt_luis",
      connected_at: secAgo(42, now),
      waiting_since: secAgo(120, now),
      wait_entered_at: secAgo(120, now),
      created_at: secAgo(130, now),
      offered_agent_id: null,
      agent_answered_at: secAgo(60, now),
      typed_mode: null,
    });
  }

  return { lines, agents, callbacks, calls, presence: [], settings: {} };
}
