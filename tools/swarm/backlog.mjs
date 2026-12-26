import { HOT_FILES } from "./config.mjs";

function scope(files, resources = []) {
  const set = new Set([...files, ...HOT_FILES.filter((hot) => files.includes(hot))]);
  return {
    write_scope: [...set],
    resources,
  };
}

export const BACKLOG = [
  {
    id: "D1",
    title: "Failed mute/hold/DTMF must not hang up the customer call",
    track: "A",
    priority: 1,
    kind: "code",
    ...scope(["lib/runtime.mjs", "tests/call-engine.test.mjs"]),
    description:
      "A failed mute, hold, or DTMF command currently falls into failCall and ends the caller's call. Only a failed dial/bridge command may fail the call; control-command failures must leave the call alive and surface an error.",
  },
  {
    id: "D2",
    title: "Mark webhook events seen only after successful processing",
    track: "A",
    priority: 1,
    kind: "code",
    ...scope(["lib/runtime.mjs", "tests/webhooks.test.mjs"]),
    description:
      "Durable webhook inbox: store the event, process it, then mark it done. A thrown handler must not poison the duplicate check; retries of a failed/aborted event must still be processed, while completed duplicates are ignored.",
  },
  {
    id: "D3",
    title: "Agent hangup in agent_answered/customer_dialing requeues instead of throwing 409",
    track: "A",
    priority: 1,
    kind: "code",
    ...scope(["lib/runtime.mjs", "lib/call-engine.mjs", "tests/webhooks.test.mjs"]),
    description:
      "If an agent hangs up while the call is in agent_answered or customer_dialing, rejectQueued throws 409 and strands the caller. The engine/runtime must release the agent and requeue or cleanly end according to state.",
  },
  {
    id: "D4",
    title: "Transfer back to queue must not carry connected_at into next offer",
    track: "A",
    priority: 1,
    kind: "code",
    ...scope(["lib/runtime.mjs", "lib/call-engine.mjs", "tests/call-engine.test.mjs"]),
    description:
      "After a transfer back to a queue, connected_at remains set. If the next agent does not answer, the runtime hangs up on the customer instead of requeuing. Clear connection fields on requeue and test the no-answer path.",
  },
  {
    id: "D5",
    title: "Store and restore staff phone endpoints per agent",
    track: "A",
    priority: 2,
    kind: "code",
    ...scope(["lib/runtime.mjs", "components/workspace/Settings.jsx", "migrations/002_telnyx_settings.sql", "tests/staff-phone.test.mjs"]),
    description:
      "Setup saves the selected agent's phone into one shared settings row and every restart loads it onto agt_maya. Persist endpoints per agent and load each agent's own endpoint.",
  },
  {
    id: "D6",
    title: "Prevent voicemail from counting as an answered agent leg",
    track: "A",
    priority: 1,
    kind: "code",
    ...scope(["lib/call-engine.mjs", "lib/runtime.mjs", "tests/call-engine.test.mjs"]),
    description:
      "Voicemail counts as an agent answering, so a caller can be bridged to personal voicemail. Require explicit acceptance (e.g. press 1 to accept or verified machine detection) before bridging.",
  },
  {
    id: "D7",
    title: "Cold transfer must confirm destination before marking transferred and must not drop caller on failure",
    track: "A",
    priority: 1,
    kind: "code",
    ...scope(["lib/call-engine.mjs", "lib/runtime.mjs", "tests/call-engine.test.mjs"]),
    description:
      "Cold transfer sets transferred before confirmation and hangs up the agent even if the transfer command failed. Confirm destination answer/transfer result first; preserve the caller and agent leg on failure.",
  },
  {
    id: "D8",
    title: "End the remaining leg after transfer hangups to avoid orphaned billable legs",
    track: "A",
    priority: 2,
    kind: "code",
    ...scope(["lib/runtime.mjs", "lib/call-engine.mjs", "tests/webhooks.test.mjs"]),
    description:
      "After a transfer, hangups are ignored and the other leg is not ended. On hangup, end any remaining active leg/conference and record cleanup.",
  },
  {
    id: "D9",
    title: "Move live call state to relational tables with transactions and versioned updates",
    track: "A",
    priority: 2,
    kind: "code",
    ...scope(["lib/runtime.mjs", "lib/db.mjs", "migrations/001_init.sql", "tests/webhooks.test.mjs"]),
    description:
      "Live state is an in-memory singleton saved as one JSON row. Use relational tables/transactions/versioned updates so concurrent instances do not silently overwrite state and save failures are not merely logged.",
  },
  {
    id: "D10",
    title: "Reconcile local active calls with Telnyx after restart",
    track: "A",
    priority: 2,
    kind: "code",
    ...scope(["lib/runtime.mjs", "lib/telnyx-client.mjs", "tests/live-call-flows.test.mjs"]),
    description:
      "Nothing reconciles with Telnyx after restart, so a missed hangup leaves an agent Busy forever. Use getCall/listActiveCalls to reconcile local state and release stale agents.",
  },
  {
    id: "D11",
    title: "Refuse blocked test staff endpoints on the dial path, not only on save",
    track: "A",
    priority: 1,
    kind: "code",
    ...scope(["lib/staff-phone.mjs", "lib/runtime.mjs", "tests/staff-phone.test.mjs"]),
    description:
      "The test-number guard runs only on save, so bad stored endpoints are still dialed. Enforce the guard at dial time and refuse any test-owned/AI-assistant/sample endpoint outside an approved test run.",
  },
  {
    id: "D12",
    title: "Route by dialed number and page all Telnyx number listings",
    track: "A",
    priority: 2,
    kind: "code",
    ...scope(["lib/runtime.mjs", "lib/ivr.mjs", "lib/telnyx-client.mjs", "tests/telnyx-client.test.mjs"]),
    description:
      "Every inbound number gets the same menu and queues; the dialed number is stored but unused, and there is one global fromNumber. Add per-number routing and paging for number listing instead of stopping at 50.",
  },
  {
    id: "D13",
    title: "Real users, server-enforced roles, audit log, login throttling, session expiry/revocation",
    track: "B",
    priority: 2,
    kind: "code",
    ...scope(["lib/operator-gate.mjs", "proxy.js", "lib/viewer.mjs", "app/api/calls/route.js", "tests/operator-gate.test.mjs"]),
    description:
      "Replace the shared password with users and agent/supervisor/admin roles enforced on the server, server-derived agent identity (ignore client agentId), audit log, login rate limiting, session expiry and revocation.",
  },
  {
    id: "D14",
    title: "Fix requireViewer fallback so per-route checks are meaningful",
    track: "B",
    priority: 2,
    kind: "code",
    ...scope(["lib/viewer.mjs", "cursor/identity.js", "tests/operator-gate.test.mjs"]),
    description:
      "requireViewer falls back to a simulated viewer when Cursor/Vercel variables are absent. Fail closed outside explicit local development and verify on Telnyx Edge.",
  },
  {
    id: "D15",
    title: "Validate outbound and transfer destinations on the server",
    track: "A",
    priority: 2,
    kind: "code",
    ...scope(["lib/call-engine.mjs", "lib/runtime.mjs", "tests/call-engine.test.mjs"]),
    description:
      "Outbound and transfer destinations are not validated server-side. Add E.164/SIP allowlist and toll-fraud checks, rejecting sample/blocked destinations in live mode.",
  },
  {
    id: "D16",
    title: "Fail closed on unsigned live webhooks when public key is missing",
    track: "A",
    priority: 1,
    kind: "code",
    ...scope(["lib/webhook-guard.mjs", "tests/signature.test.mjs"]),
    description:
      "Live mode accepts unsigned webhooks if TELNYX_PUBLIC_KEY is absent. Fail closed in live mode; keep explicit demo/test bypass only in demo mode.",
  },
  {
    id: "D17",
    title: "Hold/mute must not show success before confirmation or for skipped commands",
    track: "A",
    priority: 2,
    kind: "code",
    ...scope(["lib/runtime.mjs", "lib/call-engine.mjs", "tests/call-engine.test.mjs"]),
    description:
      "Hold and mute show success before confirmation, and {skipped:true} looks like success. Track pending state, show pending/failed, and reject skipped as success.",
  },
  {
    id: "D18",
    title: "Use unique command IDs for repeated consult/customer dials",
    track: "A",
    priority: 2,
    kind: "code",
    ...scope(["lib/runtime.mjs", "lib/call-engine.mjs", "tests/call-engine.test.mjs"]),
    description:
      "A second consult or customer dial on the same call reuses its command_id, which Telnyx ignores within 60 seconds. Mint a unique command id per dial operation.",
  },
  {
    id: "D19",
    title: "Handle Telnyx call failures via call.hangup cause, not nonexistent call.failed",
    track: "A",
    priority: 2,
    kind: "code",
    ...scope(["lib/runtime.mjs", "tests/webhooks.test.mjs"]),
    description:
      "The app handles call.failed even though Telnyx Voice API has no such event. Handle call.hangup cause values and build fixtures from official Telnyx docs.",
  },
  {
    id: "D20",
    title: "Add retention, redaction, and scoped state for caller numbers and notes",
    track: "B",
    priority: 3,
    kind: "code",
    ...scope(["lib/runtime.mjs", "components/workspace/useDesk.js", "tests/redact.test.mjs", "migrations/001_init.sql"]),
    description:
      "Caller numbers and notes are stored plaintext with no retention limit, and every browser gets full state every 2.5 seconds. Add retention expiry, redaction/minimization, and scoped/lightweight polling.",
  },
  {
    id: "D21",
    title: "Mark transfer-receiving agent Busy so they are not offered another call",
    track: "A",
    priority: 2,
    kind: "code",
    ...scope(["lib/call-engine.mjs", "tests/call-engine.test.mjs"]),
    description:
      "An agent receiving a transfer is never marked Busy and can be offered another call. Set Busy as soon as a transfer is assigned.",
  },
  {
    id: "D22",
    title: "Add wait experience: hold audio, position, max wait, overflow, business hours",
    track: "A",
    priority: 3,
    kind: "code",
    ...scope(["lib/call-engine.mjs", "lib/ivr.mjs", "lib/runtime.mjs", "tests/call-engine.test.mjs"]),
    description:
      "Callers wait with no hold audio, position, maximum wait, overflow, or business hours. Implement configurable queue wait behavior and test each path.",
  },
  {
    id: "D23",
    title: "Routing: priority and longest-idle and configurable agents/queues/IVR",
    track: "B",
    priority: 3,
    kind: "code",
    ...scope(["lib/call-engine.mjs", "lib/seed-data.mjs", "lib/ivr.mjs", "tests/call-engine.test.mjs"]),
    description:
      "Routing uses proficiency only. Add call priority and longest-idle tie-breaking; make agents, queues, contacts, and IVR configurable/editable instead of hardcoded.",
  },
  {
    id: "D24",
    title: "Readiness must reflect real DB/config health and not always report ready",
    track: "A",
    priority: 2,
    kind: "code",
    ...scope(["app/health/readiness/route.js", "lib/db.mjs", "tests/operator-gate.test.mjs"]),
    description:
      "Readiness always reports ready and local production defaults to in-memory DB. Check real DB/migrations/config and fail readiness when storage is not durable or broken.",
  },
  {
    id: "UI-RINGER",
    title: "Loud incoming-call ringer and visible banner on every page",
    track: "C",
    priority: 1,
    kind: "code",
    ...scope(["components/workspace/Workspace.jsx", "components/workspace/useDesk.js", "components/workspace/workspace.css", "public/sounds/ring.wav", "tests/no-webrtc.test.mjs"]),
    description:
      "Incoming offer loops a local original alert sound via plain <audio>, shows an animated Answer/Decline banner on every page, flashes title, respects reduced motion, rings only for offered agent, stops on every end condition, single ringing tab, Enable ringer prompt, Test ring, per-agent volume/mute/ringtone, notifications queue only, faster delivery, demo simulate rings.",
  },
  {
    id: "UI-REFINEMENT",
    title: "UI refinement: customer context in call, live supervisor, alignment, bug fixes",
    track: "C",
    priority: 2,
    kind: "code",
    ...scope(["components/workspace/Work.jsx", "components/workspace/Operations.jsx", "components/workspace/Workspace.jsx", "components/workspace/Settings.jsx"]),
    description:
      "Address screenshot findings: customer context during call, supervisor live wait/time-in-state/service level/actions, initials alignment and grammar, fewer equal-weight cards, persisted note drafts, demo-only agent switcher, configurable IVR branding.",
  },
];

export function seedTasks(store) {
  for (const task of BACKLOG) {
    store.insertTask({
      ...task,
      author_model: task.track === "C" ? "litellm/Kimi-K3" : "litellm/GLM-5.3",
      reviewer_model: task.track === "C" ? "litellm/GLM-5.3" : "litellm/Kimi-K3",
      summary: task.title,
      acceptance: `Failing test first, fix, full suite and build pass, different-model review evidence recorded.`,
    });
  }
}
