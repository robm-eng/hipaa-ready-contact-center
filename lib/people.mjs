// Page helpers for people, sessions, login failures and access audit.
// Every read and write goes through the Center app's ask/submit bridge; the
// pages keep no copy of people or sessions.
import crypto from "node:crypto";
import { closeApp, ensureApp, openApp } from "./center/app.mjs";
import { staffStateFromRecords } from "./center/staff-state.mjs";
import {
  applyTestSupport,
  listAuditForTests,
  resetPeopleTestState,
  setSessionExpiresForTests,
  setSessionIdleForTests,
  setStaffStateForTests,
  stateForTests,
  testAppOpen,
  testRecords,
  testStaffOverride,
} from "./center/test-support.mjs";

export {
  listAuditForTests,
  setSessionExpiresForTests,
  setSessionIdleForTests,
  setStaffStateForTests,
  stateForTests,
};

function denied(status, code, message) {
  return Object.assign(new Error(message || code), { status, code });
}

// Opens the one app and applies any pending test reset or test patch.
export async function ensurePeopleReady() {
  await applyTestSupport({ openApp, closeApp });
  return ensureApp();
}

export function resetPeopleForTests() {
  resetPeopleTestState();
}

// Fallback mirror for isolated unit tests that provide globalThis.contactRuntime
// without opening the Center app.
function runtimeStaffState(staffId) {
  if (!staffId) return null;
  const engine = globalThis.contactRuntime?.engine;
  if (!engine || typeof engine.snapshot !== "function") return null;
  let snap;
  try {
    snap = engine.snapshot({ liveOnly: true });
  } catch {
    return null;
  }
  const agent = (snap.agents ?? []).find((item) => item && item.id === staffId);
  if (!agent) return null;
  let offered = false;
  let liveCall = false;
  let wrapUp = false;
  for (const call of snap.calls ?? []) {
    if (!call || typeof call !== "object") continue;
    if (
      call.offered_agent_id === staffId &&
      ["queued", "agent_ringing", "agent_answered"].includes(call.state)
    ) {
      offered = true;
    }
    if (call.agent_id !== staffId) continue;
    if (call.state === "agent_ringing" || call.state === "agent_answered") offered = true;
    if (
      ["initiating", "agent_ringing", "agent_answered", "customer_dialing", "bridged", "held", "transferring"].includes(
        call.state,
      )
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
  return {
    status: agent.status || "Away",
    offered,
    liveCall,
    wrapUp,
    finishingCall: liveCall || wrapUp,
    on_call: liveCall ? "inbound" : null,
  };
}

// Synchronous test helper: reads the open local app's records, a test
// override, or the old contactRuntime mirror for isolated unit tests.
function staffStateFor(person) {
  const staffId = person?.staff_id;
  const all = testRecords();
  const override = testStaffOverride(staffId);
  const running = testAppOpen() ? {} : runtimeStaffState(staffId) || {};
  const base = staffStateFromRecords(all, person, override);
  if (testAppOpen()) return base;
  const liveCall = Boolean(base.liveCall || running.liveCall);
  const wrapUp = Boolean(base.wrapUp || running.wrapUp);
  const offered = Boolean(base.offered || running.offered);
  return {
    status: base.status !== "Away" || override?.status ? base.status : running.status || "Away",
    offered,
    liveCall,
    wrapUp,
    finishingCall: Boolean(base.finishingCall || liveCall || wrapUp),
    on_call: base.on_call ?? running.on_call ?? (liveCall ? "inbound" : null),
  };
}

export { staffStateFor };

export async function hasActiveAdmin() {
  const app = await ensurePeopleReady();
  return Boolean(await app.ask("hasActiveAdmin"));
}

export async function listPeople() {
  const app = await ensurePeopleReady();
  return app.ask("people");
}

export async function getLoginRecord(username) {
  const app = await ensurePeopleReady();
  return app.ask("loginRecord", { username });
}

// --- async Center calls: one guarded plan turn per action -------------------

export async function submitPeopleEvent(event) {
  const app = await ensurePeopleReady();
  if (!event.by && typeof event.session_id === "string" && event.session_id) {
    const found = await app.ask("session", { sessionId: event.session_id });
    return app.submit({
      ...event,
      by: { personId: found?.session?.user_id ?? null, sessionId: event.session_id },
    });
  }
  return app.submit(event);
}

export async function createFirstAdmin(input) {
  return submitPeopleEvent({
    type: "access.firstAdmin",
    username: input.username,
    display_name: input.display_name,
    ...(input.staff_id !== undefined ? { staff_id: input.staff_id } : {}),
    ...(input.takes_calls !== undefined ? { takes_calls: input.takes_calls === true } : {}),
    ...(input.line_ids !== undefined ? { line_ids: input.line_ids } : {}),
    ...(input.id !== undefined ? { id: input.id } : {}),
    password_hash: input.password_hash,
    password_salt: input.password_salt,
  });
}

export async function setupAttempt(input) {
  return submitPeopleEvent({
    type: "access.setupAttempt",
    ip: input.ip,
    verified: input.verified === true,
  });
}

export async function signInPerson(input) {
  return submitPeopleEvent({
    type: "access.signIn",
    username: input.username,
    ip: input.ip,
    verified: input.verified === true,
    ...(input.version !== undefined ? { version: input.version } : {}),
  });
}

export async function signOutSession(sessionId) {
  return submitPeopleEvent({
    type: "access.signOut",
    session_id: sessionId,
  });
}

export async function unlockSession(input) {
  return submitPeopleEvent({
    type: "access.unlock",
    session_id: input.sessionId,
    ip: input.ip,
    verified: input.verified === true,
  });
}

export async function changePasswordFor(input) {
  return submitPeopleEvent({
    type: "access.changePassword",
    session_id: input.sessionId,
    version: input.version,
    ip: input.ip,
    verified: input.verified === true,
    password_hash: input.credential?.password_hash,
    password_salt: input.credential?.password_salt,
  });
}

export async function touchSessionFor(sessionId, force = false) {
  return submitPeopleEvent({
    type: "access.touchSession",
    session_id: sessionId,
    ...(force ? { force: true } : {}),
  });
}

export async function applyPersonChange(event) {
  return submitPeopleEvent(event);
}

const TEMP_WORDS = [
  "maple",
  "river",
  "cedar",
  "amber",
  "cloud",
  "forest",
  "garden",
  "harbor",
  "island",
  "lantern",
  "meadow",
  "north",
  "ocean",
  "pepper",
  "quartz",
  "silver",
  "summit",
  "timber",
  "valley",
  "willow",
];

export function newTempPassword() {
  const first = TEMP_WORDS[crypto.randomInt(TEMP_WORDS.length)];
  const second = TEMP_WORDS[crypto.randomInt(TEMP_WORDS.length)];
  const digits = String(crypto.randomInt(1000, 10000));
  return `${first}-${second}-${digits}`;
}

export function deniedError(status, code, message) {
  return denied(status, code, message);
}
