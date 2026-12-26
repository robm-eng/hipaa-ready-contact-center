import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  RINGTONES,
  DEFAULT_RINGER_SETTINGS,
  RINGER_LEASE_MS,
  RINGER_MAX_MS,
  RINGER_TEST_MS,
  ringOfferFor,
  ringStartedAt,
  isRingTimedOut,
  notificationPayload,
  readRingerSettings,
  writeRingerSettings,
  readRingerEnabled,
  writeRingerEnabled,
  tryClaimRing,
  leaseBelongsTo,
  leaseHeldByOther,
  releaseRingLease,
  renewRingLease,
  settingsKey,
  ringtoneFor,
  sanitizeRingerSettings,
} from "../lib/ringer.mjs";
import { shortcutAction, isEditableTarget } from "../lib/shortcuts.mjs";

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  };
}

function snapshotWith(call, extraAgents = []) {
  return {
    agents: [
      {
        id: "agt_maya",
        display_name: "Maya Chen",
        status: "Available",
        skills: ["intake", "referral", "triage"],
      },
      {
        id: "agt_luis",
        display_name: "Luis Ortega",
        status: "Available",
        skills: ["intake", "referral", "triage"],
      },
      ...extraAgents,
    ],
    calls: call ? [call] : [],
  };
}

const offeredCall = (overrides = {}) => ({
  id: "call-1",
  state: "queued",
  direction: "inbound",
  queue_id: "q_intake",
  offered_agent_id: "agt_maya",
  caller_label: "Jordan Alvarez",
  caller_number: "+14155550181",
  queue_entered_at: new Date().toISOString(),
  created_at: new Date().toISOString(),
  ...overrides,
});

test("ring starts only for the agent offered the call and stops on every end condition", () => {
  const live = offeredCall();
  const snap = snapshotWith(live);
  assert.equal(ringOfferFor({ snapshot: snap, agentId: "agt_maya" })?.id, "call-1");
  assert.equal(ringOfferFor({ snapshot: snap, agentId: "agt_luis" }), null);
  // Unassigned queue calls are visual only; they do not sound in every tab.
  assert.equal(
    ringOfferFor({ snapshot: snapshotWith(offeredCall({ offered_agent_id: null })), agentId: "agt_maya" }),
    null,
  );
  // Answer: agent now owns the call and it is active.
  assert.equal(
    ringOfferFor({
      snapshot: snapshotWith(offeredCall({ state: "bridged", agent_id: "agt_maya" })),
      agentId: "agt_maya",
    }),
    null,
  );
  // Decline / reassignment: offer moved or removed, so the first agent stops
  // ringing while the newly offered agent starts ringing.
  assert.equal(
    ringOfferFor({
      snapshot: snapshotWith(offeredCall({ offered_agent_id: "agt_luis" })),
      agentId: "agt_maya",
    }),
    null,
  );
  assert.equal(
    ringOfferFor({
      snapshot: snapshotWith(offeredCall({ offered_agent_id: "agt_luis" })),
      agentId: "agt_luis",
    })?.id,
    "call-1",
  );
  assert.equal(
    ringOfferFor({ snapshot: snapshotWith(null), agentId: "agt_maya" }),
    null,
  );
  // Caller hung up / ended / transferred.
  for (const state of ["ended", "transferred", "ivr", "initiating"]) {
    assert.equal(
      ringOfferFor({ snapshot: snapshotWith(offeredCall({ state })), agentId: "agt_maya" }),
      null,
      state,
    );
  }
  // Lost connection, stale data, signed-out/denied viewer.
  assert.equal(
    ringOfferFor({ snapshot: snap, agentId: "agt_maya", stale: true }),
    null,
  );
  assert.equal(
    ringOfferFor({ snapshot: snap, agentId: "agt_maya", denied: true }),
    null,
  );
  assert.equal(
    ringOfferFor({ snapshot: snap, agentId: "agt_maya", online: false }),
    null,
  );
  // Busy agent or pending wrap-up must not ring over existing work.
  assert.equal(
    ringOfferFor({
      snapshot: {
        agents: snap.agents,
        calls: [
          live,
          { id: "call-busy", state: "bridged", agent_id: "agt_maya" },
        ],
      },
      agentId: "agt_maya",
    }),
    null,
  );
  assert.equal(
    ringOfferFor({
      snapshot: {
        agents: snap.agents,
        calls: [
          live,
          {
            id: "call-wrap",
            state: "ended",
            agent_id: "agt_maya",
            connected_at: new Date().toISOString(),
            disposition: null,
          },
        ],
      },
      agentId: "agt_maya",
    }),
    null,
  );
  // Timeout safety stop.
  const started = Date.now();
  assert.equal(isRingTimedOut(started, started + 1000, RINGER_MAX_MS), false);
  assert.equal(isRingTimedOut(started, started + RINGER_MAX_MS, RINGER_MAX_MS), true);
  assert.equal(isRingTimedOut(NaN, started, RINGER_MAX_MS), false);
});

test("a browser offer rings from when the offer started even after a long wait in line", () => {
  const waitedLong = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const offeredNow = new Date().toISOString();
  const browserOffer = offeredCall({
    state: "agent_ringing",
    staff_audio: "browser",
    agent_id: "agt_maya",
    offered_agent_id: "agt_maya",
    queue_entered_at: waitedLong,
    created_at: waitedLong,
    last_offered_at: offeredNow,
  });
  assert.equal(
    ringOfferFor({ snapshot: snapshotWith(browserOffer), agentId: "agt_maya" })?.id,
    "call-1",
  );
  assert.equal(ringStartedAt(browserOffer), Date.parse(offeredNow));
  assert.equal(isRingTimedOut(ringStartedAt(browserOffer), Date.now(), RINGER_MAX_MS), false);
  // A browser offer that has itself been ringing for 5 minutes still stops.
  const staleOffer = { ...browserOffer, last_offered_at: waitedLong };
  assert.equal(isRingTimedOut(ringStartedAt(staleOffer), Date.now(), RINGER_MAX_MS), true);
  // The old staff-phone path keeps timing from when the caller joined the queue.
  const oldOffer = offeredCall({
    state: "queued",
    offered_agent_id: "agt_maya",
    queue_entered_at: waitedLong,
    created_at: waitedLong,
    last_offered_at: offeredNow,
  });
  assert.equal(ringStartedAt(oldOffer), Date.parse(waitedLong));
  assert.equal(isRingTimedOut(ringStartedAt(oldOffer), Date.now(), RINGER_MAX_MS), true);
});

test("ringer settings persist per agent, clamp volume, and validate ringtone", () => {
  const store = memoryStorage();
  assert.deepEqual(readRingerSettings("agt_maya", store), DEFAULT_RINGER_SETTINGS);
  const saved = writeRingerSettings(
    "agt_maya",
    { volume: 2, muted: true, ringtone: "chime", notifications: true },
    store,
  );
  assert.equal(saved.volume, 1);
  assert.equal(saved.muted, true);
  assert.equal(saved.ringtone, "chime");
  assert.equal(saved.notifications, true);
  assert.deepEqual(readRingerSettings("agt_maya", store), saved);
  assert.deepEqual(readRingerSettings("agt_luis", store), DEFAULT_RINGER_SETTINGS);
  assert.notEqual(settingsKey("agt_maya"), settingsKey("agt_luis"));
  assert.equal(sanitizeRingerSettings({ volume: -3 }).volume, 0);
  assert.equal(sanitizeRingerSettings({ ringtone: "nope" }).ringtone, "classic");
  assert.equal(writeRingerSettings("agt_maya", { ringtone: "nope" }, store).ringtone, "classic");
  assert.equal(readRingerEnabled("agt_maya", store), false);
  writeRingerEnabled("agt_maya", true, store);
  assert.equal(readRingerEnabled("agt_maya", store), true);
  assert.equal(readRingerEnabled("agt_luis", store), false);
  writeRingerEnabled("agt_maya", false, store);
  assert.equal(readRingerEnabled("agt_maya", store), false);
  // Broken storage never throws.
  const broken = {
    getItem() {
      throw new Error("denied");
    },
    setItem() {
      throw new Error("full");
    },
    removeItem() {
      throw new Error("denied");
    },
  };
  assert.deepEqual(readRingerSettings("agt_maya", broken), DEFAULT_RINGER_SETTINGS);
  assert.doesNotThrow(() => writeRingerEnabled("agt_maya", true, broken));
});

test("multiple tabs share one ring lease and a dead tab's lease expires", () => {
  const store = memoryStorage();
  const now = Date.now();
  assert.equal(
    tryClaimRing({ agentId: "agt_maya", offerId: "call-1", tabId: "tab-a", now, storage: store }),
    true,
  );
  assert.equal(
    tryClaimRing({
      agentId: "agt_maya",
      offerId: "call-1",
      tabId: "tab-b",
      now: now + 100,
      storage: store,
    }),
    false,
  );
  assert.equal(
    leaseBelongsTo({ agentId: "agt_maya", offerId: "call-1", tabId: "tab-a", storage: store }),
    true,
  );
  assert.equal(
    leaseHeldByOther({ agentId: "agt_maya", offerId: "call-1", tabId: "tab-b", now: now + 100, storage: store }),
    true,
  );
  // Only one tab plays sound for one offer.
  assert.equal(
    tryClaimRing({
      agentId: "agt_maya",
      offerId: "call-2",
      tabId: "tab-b",
      now: now + 200,
      storage: store,
    }),
    true,
  );
  // Expired lease from a crashed tab can be taken over.
  const store2 = memoryStorage();
  assert.equal(
    tryClaimRing({ agentId: "agt_luis", offerId: "call-9", tabId: "tab-a", now, storage: store2 }),
    true,
  );
  assert.equal(
    tryClaimRing({
      agentId: "agt_luis",
      offerId: "call-9",
      tabId: "tab-b",
      now: now + RINGER_LEASE_MS + 1,
      storage: store2,
    }),
    true,
  );
  assert.equal(
    leaseBelongsTo({ agentId: "agt_luis", offerId: "call-9", tabId: "tab-b", storage: store2 }),
    true,
  );
  renewRingLease({
    agentId: "agt_luis",
    offerId: "call-9",
    tabId: "tab-b",
    now: now + RINGER_LEASE_MS + 100,
    storage: store2,
  });
  assert.equal(
    leaseHeldByOther({
      agentId: "agt_luis",
      offerId: "call-9",
      tabId: "tab-a",
      now: now + RINGER_LEASE_MS + 200,
      storage: store2,
    }),
    true,
  );
  releaseRingLease({ agentId: "agt_luis", offerId: "call-9", tabId: "tab-b", storage: store2 });
  assert.equal(
    tryClaimRing({
      agentId: "agt_luis",
      offerId: "call-9",
      tabId: "tab-a",
      now: now + RINGER_LEASE_MS + 300,
      storage: store2,
    }),
    true,
  );
});

test("desktop notification shows the queue only, never caller details", () => {
  const call = offeredCall();
  const payload = notificationPayload(call, "General Support");
  assert.equal(payload.title, "Incoming call");
  assert.match(payload.body, /General Support/);
  assert.doesNotMatch(payload.body, /Jordan|415|555|0181/);
  assert.doesNotMatch(payload.title, /Jordan|415/);
  const generic = notificationPayload(call, "");
  assert.match(generic.body, /queue/i);
  assert.doesNotMatch(generic.body, /Jordan|415/);
});

test("ringtone files are original local WAV assets and the ringer uses plain audio only", async () => {
  assert.ok(RINGTONES.length >= 2);
  assert.ok(RINGER_TEST_MS >= 1000, "test ring lasts long enough to hear");
  for (const tone of RINGTONES) {
    assert.match(tone.src, /^\/sounds\/ring-[a-z]+\.wav$/);
    assert.equal(ringtoneFor(tone.id).id, tone.id);
    const bytes = await readFile(path.join(process.cwd(), "public", tone.src));
    assert.equal(bytes.toString("ascii", 0, 4), "RIFF");
    assert.equal(bytes.toString("ascii", 8, 12), "WAVE");
    assert.equal(bytes.readUInt32LE(24), 8000);
    assert.ok(bytes.length > 4000, "ringtone must not be empty");
    let nonZero = false;
    for (let i = 44; i < bytes.length; i += 1) {
      if (bytes[i] !== 0) {
        nonZero = true;
        break;
      }
    }
    assert.ok(nonZero, "ringtone must contain audio samples");
  }
  const ringer = await readFile("components/workspace/Ringer.jsx", "utf8");
  assert.match(ringer, /<audio/);
  assert.match(ringer, /aria-hidden="true"/);
  assert.match(ringer, /audioRef/);
  assert.doesNotMatch(ringer, /getUserMedia|navigator\.mediaDevices|AudioContext|MediaStream/);
  const workspace = await readFile("components/workspace/Workspace.jsx", "utf8");
  assert.match(workspace, /<RingerAudio/);
  assert.match(workspace, /<RingerNotice/);
  assert.match(workspace, /<RingerPanel/);
  assert.match(workspace, /Incoming call · Contact Center/);
  assert.match(workspace, /prefers-reduced-motion/);
  const useDesk = await readFile("components/workspace/useDesk.js", "utf8");
  assert.match(useDesk, /new EventSource\("\/api\/events"\)/);
  assert.match(useDesk, /setInterval\(refresh, 800\)/);
  assert.doesNotMatch(useDesk, /location\.hostname/);
  const events = await readFile("app/api/events/route.js", "utf8");
  assert.doesNotMatch(events, /snapshot\s*:/);
  assert.match(events, /X-Accel-Buffering/);
});

test("keyboard shortcuts answer, decline, mute, hold and ignore typing or modifiers", () => {
  assert.equal(shortcutAction({ key: "a", hasOffer: true }), "answer");
  assert.equal(shortcutAction({ key: "A", hasOffer: true }), "answer");
  assert.equal(shortcutAction({ key: "a", hasOffer: true, ctrlKey: true }), null);
  assert.equal(shortcutAction({ key: "d", hasOffer: true, offeredToMe: true }), "decline");
  assert.equal(shortcutAction({ key: "d", hasOffer: true, offeredToMe: false }), null);
  assert.equal(
    shortcutAction({ key: "m", hasCall: true, connected: true, muted: false }),
    "mute",
  );
  assert.equal(
    shortcutAction({ key: "m", hasCall: true, connected: true, muted: true }),
    "unmute",
  );
  assert.equal(
    shortcutAction({ key: "h", hasCall: true, connected: true, held: false }),
    "hold",
  );
  assert.equal(
    shortcutAction({ key: "h", hasCall: true, connected: true, held: true }),
    "unhold",
  );
  assert.equal(
    shortcutAction({ key: "m", hasCall: true, connected: false }),
    null,
  );
  assert.equal(
    shortcutAction({
      key: "a",
      hasOffer: true,
      target: { tagName: "INPUT", isContentEditable: false },
    }),
    null,
  );
  assert.equal(
    shortcutAction({
      key: "m",
      hasCall: true,
      connected: true,
      target: { tagName: "TEXTAREA", isContentEditable: false },
    }),
    null,
  );
  assert.equal(isEditableTarget({ tagName: "SELECT" }), true);
  assert.equal(isEditableTarget({ tagName: "DIV", isContentEditable: true }), true);
  assert.equal(isEditableTarget({ tagName: "BODY", isContentEditable: false }), false);
});

test("workspace source wires keyboard shortcuts and keeps the agent picker in live mode", async () => {
  const workspace = await readFile("components/workspace/Workspace.jsx", "utf8");
  assert.match(workspace, /shortcutAction\(/);
  assert.match(workspace, /aria-label="Agent"/);
  assert.doesNotMatch(workspace, /<strong>\{agent\.display_name\}<\/strong>/);
  assert.match(workspace, /localStorage\.setItem\(AGENT_STORAGE_KEY/);
  assert.match(workspace, /savedAgentId\(localStorage/);
  const callBar = await readFile("components/workspace/CallBar.jsx", "utf8");
  const bar = await readFile("components/workspace/bar.mjs", "utf8");
  assert.match(callBar, /attrs\["aria-keyshortcuts"\] = button\.shortcut;/);
  for (const key of ["A", "D", "M", "H"]) {
    assert.match(bar, new RegExp(`shortcut: "${key}"`));
  }
  assert.match(callBar, /e\.key === "Escape"/);
});
