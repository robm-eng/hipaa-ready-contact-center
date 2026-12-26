// Step supervise: the supervisor listening, coaching and joining proof in real
// browser windows against the relay sound program and fake Telnyx. Made-up
// people and numbers only. Listening audio is checked by decoding the PCMU
// frames the relay sends to each browser and measuring exact tone bins.
import { decodePcmu } from "../../lib/softphone-client/pcmu.mjs";

const TONE = { caller: 300, maya: 750, priya: 1100, luis: 1400, owen: 2000 };
const TONE_MIN = 0.05;
const QUIET_MAX = 0.03;
const ALL_FREQS = [300, 750, 1100, 1400, 2000];

function dft(samples, hz) {
  const w = (2 * Math.PI * hz) / 8000;
  let re = 0;
  let im = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const s = samples[i];
    re += s * Math.cos(w * i);
    im -= s * Math.sin(w * i);
  }
  return (2 * Math.sqrt(re * re + im * im)) / samples.length;
}
function ampAt(pcm, hz) {
  return dft(decodePcmu(pcm), hz);
}
function analyze(frames, freqs = ALL_FREQS) {
  return frames.map((f) => {
    const samples = decodePcmu(f.pcm);
    const amps = {};
    for (const hz of freqs) amps[hz] = dft(samples, hz);
    return { at: f.at, amps };
  });
}
function rmsOf(pcm) {
  const s = decodePcmu(pcm);
  let sum = 0;
  for (let i = 0; i < s.length; i += 1) sum += s[i] * s[i];
  return Math.sqrt(sum / s.length);
}
function median(values) {
  const list = [...values].sort((a, b) => a - b);
  if (!list.length) return null;
  const mid = Math.floor(list.length / 2);
  return list.length % 2 ? list[mid] : (list[mid - 1] + list[mid]) / 2;
}
function maxGap(frames) {
  let gap = 0;
  for (let i = 1; i < frames.length; i += 1) gap = Math.max(gap, frames[i].at - frames[i - 1].at);
  return gap;
}
function summaryOf(rows, freqs) {
  const out = { frames: rows.length };
  for (const hz of freqs) {
    const vals = rows.map((r) => r.amps[hz]);
    out[hz] = vals.length
      ? { min: Number(Math.min(...vals).toFixed(3)), med: Number(median(vals).toFixed(3)), max: Number(Math.max(...vals).toFixed(3)) }
      : null;
  }
  return out;
}
function mostHave(rows, hz, min = TONE_MIN, share = 0.7) {
  if (!rows.length) return false;
  const hit = rows.filter((r) => r.amps[hz] >= min).length;
  return hit / rows.length >= share;
}
function allQuiet(rows, hz, max = QUIET_MAX) {
  return rows.every((r) => r.amps[hz] <= max);
}
function detailOf(entry) {
  const out = {};
  for (const piece of String(entry?.detail || "").split(";")) {
    const i = piece.indexOf("=");
    if (i <= 0) continue;
    out[piece.slice(0, i).trim()] = piece.slice(i + 1).trim();
  }
  return out;
}

export async function run(day) {
  const {
    check, note, until, sleep, pages, inbound, waitGather, waitState, waitUi,
    pressDigits, snapshot, apiState, apiGet, apiPost, safeRoomStats, gotoPage,
    shotRole, setStatus, expectAudit, setCallerTone, callerRx, setMicTone,
    micCalls, wsFrames, wsTexts, wsSocketInfo, setShotLimit, startPhone, pageText,
    simulateHangup, auditEntries, finishedState, WORK_TITLE,
  } = day;

  setShotLimit(12);
  const sameSet = (list, want) =>
    Array.isArray(list) && list.length === want.length && want.every((x) => list.includes(x));
  const callIn = (state, id) => (state.snapshot?.calls ?? []).find((c) => c.id === id) || null;
  async function getCall(id) {
    const state = await apiState();
    return callIn(state, id);
  }
  async function waitCall(label, id, pred, timeout = 15000, interval = 80) {
    return waitState(label, (state) => {
      const call = callIn(state, id);
      return call && pred(call, state) ? call : null;
    }, timeout, interval);
  }
  async function waitRelay(label, callId, pred, timeout = 15000, interval = 60) {
    return until(label, async () => {
      const stats = await safeRoomStats(callId);
      return stats && pred(stats) ? stats : null;
    }, timeout, interval);
  }
  const waitText = (role, label, pattern, timeout = 12000) =>
    until(`${role} ${label}`, async () => {
      const txt = await pageText(role);
      return pattern.test(txt) ? txt : null;
    }, timeout, 100);
  function sessionOf(call, supervisorId) {
    return (call?.supervision ?? []).find((s) => s?.supervisor_id === supervisorId) || null;
  }
  async function waitSession(label, callId, supervisorId, pred = () => true, timeout = 15000) {
    return waitState(label, (state) => {
      const call = callIn(state, callId);
      const entry = sessionOf(call, supervisorId);
      return entry && entry.state === "active" && pred(entry, call, state) ? { entry, call } : null;
    }, timeout, 80);
  }
  async function waitNoSession(label, callId, supervisorId, timeout = 15000) {
    return waitState(label, (state) => {
      const call = callIn(state, callId);
      return call && !sessionOf(call, supervisorId) ? call : null;
    }, timeout, 80);
  }
  async function waitAudit(label, sessionId, action, reason = null, timeout = 15000) {
    return until(label, async () => {
      const rows = await auditEntries();
      return rows.find((row) =>
        row.action === action &&
        detailOf(row).session === sessionId &&
        (reason == null || detailOf(row).reason === reason)
      ) || null;
    }, timeout, 150);
  }
  async function waitWrap(role) {
    await waitUi(role, "wrap-up form", () => Boolean(document.querySelector("form.notes")), 12000);
  }
  async function saveOutcome(role, label) {
    await waitWrap(role);
    await pages[role].page.locator("form.notes label.pick", { hasText: label }).first().click();
    await pages[role].page.locator("form.notes button.primary").first().click();
    await waitUi(role, "wrap-up form closed", () => !document.querySelector("form.notes"), 12000).catch(() => {});
  }
  async function waitFinished(callId, label, agentId = null, timeout = 15000) {
    return until(label, async () => {
      if (agentId) {
        const state = await apiState();
        const agent = state.snapshot?.agents?.find((a) => a.id === agentId);
        if (agent?.status !== "Available") return null;
      }
      const finished = await finishedState();
      return (finished.calls ?? []).find((c) => c.id === callId && c.disposition) || null;
    }, timeout, 80);
  }
  function liveRowButton(role, callId, label) {
    const row = pages[role].page.locator(`section.supervision-live tr[data-call="${callId}"]`);
    return row.getByRole("button", { name: label, exact: true });
  }
  if (typeof setShotLimit === "function") setShotLimit(12);

  const sessionPlan = new Map(); // session id -> { callId, supervisor, reason }
  function planSession(sessionId, callId, supervisor, reason) {
    sessionPlan.set(sessionId, { callId, supervisor, reason });
    return sessionId;
  }
  const ALL_SESSIONS = [];

  // ---- Staff ready: Maya Available, Luis Away, Priya Away, Owen Away.
  for (const [role, agentId, status] of [
    ["agent1", "agt_maya", "Available"],
    ["agent2", "agt_luis", "Away"],
    ["supervisor", "agt_priya", "Away"],
    ["supervisor2", "agt_owen", "Away"],
  ]) {
    await gotoPage(role, "#work", WORK_TITLE);
    await setStatus(role, agentId, status);
  }
  for (const role of ["agent1", "agent2"]) {
    await until(`${role} phone ready`, async () => pages[role].page.evaluate(
      () => document.querySelector('button.sp-chip[data-status="ready"]') !== null,
    ), 15000, 150);
  }
  check("supervisor window has no browser phone started yet",
    (await pages.supervisor.page.evaluate(() => Boolean(document.querySelector('button.sp-chip')))) &&
    (await micCalls("supervisor")) === 0);

  async function ringAgent(phone, agentId, { tone = 0 } = {}) {
    const fakeCall = inbound(phone);
    const cc = fakeCall.call_control_id;
    await waitGather(cc);
    if (tone) setCallerTone(cc, tone);
    pressDigits(cc, "1");
    const offered = await waitState(`offered to ${agentId}`, (state) => {
      const call = (state.snapshot?.calls ?? []).find(
        (c) => c.caller_number === phone && c.state === "agent_ringing",
      );
      return call && call.offered_agent_id === agentId ? call : null;
    }, 15000, 80);
    return { cc, phone, callId: offered.id };
  }

  // ================= Call 1 with Maya on the line =================
  const call1 = await ringAgent(day.CALLERS[0], "agt_maya", { tone: TONE.caller });
  const cc1 = call1.cc;
  await until("agent1 answer visible", async () => pages.agent1.page.locator("section.callbar button.answer").count(), 12000, 60);
  await pages.agent1.page.locator("section.callbar button.answer").first().click();
  const c1 = await waitCall("Call 1 bridged with Maya", call1.callId,
    (call) => call.state === "bridged" && call.agent_id === "agt_maya" && call.connected_at);
  check("Call 1 is answered by Maya", c1.agent_id === "agt_maya" && c1.state === "bridged", { id: c1.id });
  await setMicTone("agent1", TONE.maya);
  const baseStats = await waitRelay("Call 1 relay Maya talking", c1.id, (stats) =>
    sameSet(stats.talk, ["agt_maya"]) && stats.hold === false &&
    (stats.browsers ?? []).some((b) => b.user === "agt_maya" && b.socket != null),
  );
  check("before listening the caller hears only Maya and nobody is listening",
    sameSet(baseStats.listen, []) && (baseStats.coach ?? []).length === 0 &&
    (baseStats.browsers ?? []).some((b) => b.user === "agt_maya" && b.socket != null),
    { talk: baseStats.talk, listen: baseStats.listen, coach: baseStats.coach });
  await until("caller hears Maya tone", async () => {
    const frames = callerRx(cc1, { since: Date.now() - 700 }).frames;
    return frames.length >= 5 && frameTailHas(frames, TONE.maya);
  }, 4000, 40).catch(() => {});
  // Wait for real caller/Maya tones before listening starts.
  await until("supervisor base tones ready", async () => {
    const callerFrames = callerRx(cc1, { since: Date.now() - 700 }).frames;
    const mayaFrames = wsFrames("agent1", { dir: "in", since: Date.now() - 700, room: c1.id });
    return callerFrames.slice(-5).every((f) => ampAt(f.pcm, TONE.maya) >= TONE_MIN) &&
      mayaFrames.slice(-5).length === 5 &&
      mayaFrames.slice(-5).every((f) => ampAt(f.pcm, TONE.caller) >= TONE_MIN);
  }, 5000, 40);
  function frameTailHas(frames, hz) {
    return frames.slice(-3).some((f) => ampAt(f.pcm, hz) >= TONE_MIN);
  }

  // Supervisor opens the live calls list.
  await gotoPage("supervisor", "#operations", "Supervisor");
  await waitUi("supervisor", "Call 1 live row", (id) => {
    const row = document.querySelector(`section.supervision-live tr[data-call="${id}"]`);
    return Boolean(row && row.querySelector("button"));
  }, 12000, c1.id);
  const liveText = await pageText("supervisor");
  check("live calls list shows Call 1 with a Listen action",
    /Live calls/.test(liveText) && /Listen/.test(liveText), liveText.slice(0, 260));
  await shotRole("supervisor", "s1-live-calls", { scrollSelector: "section.supervision-live", wait: 220 });

  // ---- 10 Listen press -> first heard sound cycles, leaving between.
  const listenLatencies = [];
  for (let i = 0; i < 10; i += 1) {
    const pressAt = Date.now();
    await liveRowButton("supervisor", c1.id, "Listen").click();
    const sock = await until(`listen socket cycle ${i + 1}`, async () => {
      const list = wsSocketInfo("supervisor", c1.id).filter((s) => s.openedAt >= pressAt);
      return list.length ? list[list.length - 1] : null;
    }, 5000, 20);
    const active = await waitSession(`listen active cycle ${i + 1}`, c1.id, "agt_priya", (entry, call) => call.id === c1.id);
    const sessionId = planSession(active.entry.id, c1.id, "agt_priya", "left");
    ALL_SESSIONS.push({ id: sessionId, callId: c1.id, supervisor: "agt_priya", reason: "left", label: `cycle-${i + 1}` });
    const heard = await until(`first sound cycle ${i + 1}`, async () => {
      const frames = wsFrames("supervisor", { dir: "in", since: pressAt, room: c1.id, socket: sock.socket });
      const first = frames.find((f) => ampAt(f.pcm, TONE.caller) >= TONE_MIN || ampAt(f.pcm, TONE.maya) >= TONE_MIN);
      return first || null;
    }, 6000, 15);
    listenLatencies.push(heard.at - pressAt);
    check(`cycle ${i + 1}: Listen gives sound and never asks for a microphone`,
      (await micCalls("supervisor")) === 0,
      { latencyMs: heard.at - pressAt, micCalls: await micCalls("supervisor") });
    await pages.supervisor.page.locator("section.supervision-session-bar button", { hasText: "Leave" }).first().click();
    await waitNoSession(`left cycle ${i + 1}`, c1.id, "agt_priya");
    await waitRelay(`relay empty cycle ${i + 1}`, c1.id, (stats) => sameSet(stats.listen, []));
    await until(`listener socket closed cycle ${i + 1}`, async () => {
      const info = wsSocketInfo("supervisor", c1.id).find((s) => s.socket === sock.socket);
      return info && info.closedAt != null;
    }, 3000, 20);
  }
  const listenMedian = Math.round(median(listenLatencies));
  const listenSlowest = Math.max(...listenLatencies);
  note("listen press to first heard sound (10 times)", {
    latenciesMs: listenLatencies, medianMs: listenMedian, slowestMs: listenSlowest,
  });
  check("Listen press to first sound: median and slowest are prompt",
    listenMedian != null && listenMedian <= 1500 && listenSlowest <= 4000,
    { medianMs: listenMedian, slowestMs: listenSlowest });
  check("ten listening sessions asked for no microphone", (await micCalls("supervisor")) === 0);

  // ---- Main listening session on Call 1 (kept through coach/join/hold/handover).
  const mainPressAt = Date.now();
  await liveRowButton("supervisor", c1.id, "Listen").click();
  const mainActive = await waitSession("main listening active", c1.id, "agt_priya");
  const mainSessionId = planSession(mainActive.entry.id, c1.id, "agt_priya", "call_ended");
  ALL_SESSIONS.push({ id: mainSessionId, callId: c1.id, supervisor: "agt_priya", reason: "call_ended", label: "main-call-1" });
  const mainSock = await until("main listening socket", async () => {
    const list = wsSocketInfo("supervisor", c1.id).filter((s) => s.openedAt >= mainPressAt);
    return list.length ? list[list.length - 1] : null;
  }, 5000, 20);
  await waitRelay("relay main listening", c1.id, (stats) =>
    sameSet(stats.listen, ["agt_priya"]) && sameSet(stats.talk, ["agt_maya"]) &&
    stats.hold === false && (stats.coach ?? []).length === 0,
  );
  await until("supervisor hears caller and Maya", async () => {
    const frames = wsFrames("supervisor", { dir: "in", since: mainPressAt, room: c1.id, socket: mainSock.socket });
    if (frames.length < 12) return false;
    const rows = analyze(frames.slice(-8), [TONE.caller, TONE.maya, TONE.priya]);
    return mostHave(rows, TONE.caller) && mostHave(rows, TONE.maya);
  }, 6000, 40);
  // Give the listening transition time, then prove caller/staff had no gap and no clear.
  while (Date.now() - mainPressAt < 950) await sleep(60);
  const listenWindowEnd = Date.now();
  const callerWindow = callerRx(cc1, { since: mainPressAt - 200 });
  const callerDuring = callerWindow.frames.filter((f) => f.at >= mainPressAt - 50 && f.at <= listenWindowEnd);
  const clearsDuring = callerWindow.events.filter((e) => e.at >= mainPressAt - 50);
  const staffDuring = wsFrames("agent1", { dir: "in", since: mainPressAt - 200, room: c1.id })
    .filter((f) => f.at >= mainPressAt - 50 && f.at <= listenWindowEnd);
  check("caller leg receives no gap and no clear when listening starts",
    callerDuring.length >= 30 && maxGap(callerDuring) <= 150 && clearsDuring.length === 0,
    { frames: callerDuring.length, maxGapMs: maxGap(callerDuring), clears: clearsDuring.map((e) => e.event) });
  check("staff browser receives no gap and no clear when listening starts",
    staffDuring.length >= 30 && maxGap(staffDuring) <= 150,
    { frames: staffDuring.length, maxGapMs: maxGap(staffDuring) });

  const sampleStart = Date.now();
  await sleep(450);
  const supListenRows = analyze(wsFrames("supervisor", { dir: "in", since: sampleStart, room: c1.id, socket: mainSock.socket }));
  const callerListenRows = analyze(callerRx(cc1, { since: sampleStart }).frames);
  const mayaListenRows = analyze(wsFrames("agent1", { dir: "in", since: sampleStart, room: c1.id }));
  check("supervisor listening hears caller (300) and staff (750) together",
    mostHave(supListenRows, TONE.caller) && mostHave(supListenRows, TONE.maya) &&
    allQuiet(supListenRows, TONE.priya) && allQuiet(supListenRows, TONE.luis),
    summaryOf(supListenRows, [TONE.caller, TONE.maya, TONE.priya]));
  check("caller hears only staff (750) while supervisor listens",
    callerListenRows.length >= 8 && mostHave(callerListenRows, TONE.maya) &&
    allQuiet(callerListenRows, TONE.caller) && allQuiet(callerListenRows, TONE.priya) &&
    allQuiet(callerListenRows, TONE.luis),
    summaryOf(callerListenRows, [TONE.caller, TONE.maya, TONE.priya]));
  check("staff hears only caller (300) while supervisor listens",
    mayaListenRows.length >= 8 && mostHave(mayaListenRows, TONE.caller) &&
    allQuiet(mayaListenRows, TONE.maya) && allQuiet(mayaListenRows, TONE.priya),
    summaryOf(mayaListenRows, [TONE.caller, TONE.maya, TONE.priya]));

  const supListenText = await waitText("supervisor", "listening bar text", /Only you can hear this/);
  check("supervisor bar says Listening and only you can hear this",
    /Listening/.test(supListenText) && /Only you can hear this/.test(supListenText), supListenText.slice(0, 280));
  await waitText("agent1", "staff note listening", /Priya is listening/);
  check("Maya's call bar notes Priya is listening", /Priya is listening/.test(await pageText("agent1")));
  await shotRole("supervisor", "s2-listening", { wait: 200 });
  await shotRole("agent1", "s5-staff-bar-listening", { wait: 200 });

  // ---- Coach: only Maya hears Priya; caller never gets the coach tone.
  await setMicTone("supervisor", TONE.priya);
  await pages.supervisor.page.locator("section.supervision-session-bar button", { hasText: /^Coach$/ }).first().click();
  const coached = await waitSession("main coaching", c1.id, "agt_priya", (e) => e.mode === "coach" && e.target_id === "agt_maya");
  check("coaching uses the same session and asks for the microphone once",
    coached.entry.id === mainSessionId && (await micCalls("supervisor")) === 1,
    { session: coached.entry.id, mode: coached.entry.mode, micCalls: await micCalls("supervisor") });
  const coachAt = Date.now();
  const coachStats = await waitRelay("relay coach Maya", c1.id, (stats) =>
    sameSet(stats.talk, ["agt_maya"]) && sameSet(stats.listen, []) &&
    (stats.coach ?? []).some((c) => c.by === "agt_priya" && sameSet(c.to, ["agt_maya"])) &&
    stats.hold === false,
  );
  check("relay routes coach voice only to Maya", coachStats.coach.some((c) => c.by === "agt_priya" && sameSet(c.to, ["agt_maya"])),
    { talk: coachStats.talk, listen: coachStats.listen, coach: coachStats.coach });
  await sleep(400);
  await until("Maya hears coach tone 1100", async () => {
    const rows = analyze(wsFrames("agent1", { dir: "in", since: coachAt, room: c1.id }), [TONE.caller, TONE.priya]);
    return rows.length >= 8 && mostHave(rows.slice(-6), TONE.caller) && mostHave(rows.slice(-6), TONE.priya);
  }, 6000, 40);
  const coachSampleAt = Date.now();
  await sleep(450);
  const mayaCoachRows = analyze(wsFrames("agent1", { dir: "in", since: coachSampleAt, room: c1.id }));
  const supCoachRows = analyze(wsFrames("supervisor", { dir: "in", since: coachSampleAt, room: c1.id, socket: mainSock.socket }));
  check("Maya hears caller (300) and coach (1100)", mostHave(mayaCoachRows, TONE.caller) && mostHave(mayaCoachRows, TONE.priya),
    summaryOf(mayaCoachRows, [TONE.caller, TONE.priya]));
  check("coach hears caller and Maya but not own voice",
    mostHave(supCoachRows, TONE.caller) && mostHave(supCoachRows, TONE.maya) && allQuiet(supCoachRows, TONE.priya),
    summaryOf(supCoachRows, [TONE.caller, TONE.maya, TONE.priya]));
  await waitText("supervisor", "coaching bar text", /Coaching/);
  const coachUi = await pageText("supervisor");
  check("supervisor bar says Coaching and only Maya hears you",
    /Coaching/.test(coachUi) && /Only Maya hears you/.test(coachUi), coachUi.slice(0, 280));
  await waitText("agent1", "staff note coaching", /Priya is coaching you/);
  await shotRole("supervisor", "s3-coaching", { wait: 200 });

  // ---- Back to listening: coach tone gone at once; caller frames never had 1100.
  const backListenAt = Date.now();
  await pages.supervisor.page.locator("section.supervision-session-bar button", { hasText: /^Listen$/ }).first().click();
  await waitSession("back to listen", c1.id, "agt_priya", (e) => e.mode === "listen" && e.id === mainSessionId);
  await waitRelay("relay back to listen", c1.id, (stats) =>
    sameSet(stats.talk, ["agt_maya"]) && sameSet(stats.listen, ["agt_priya"]) &&
    (stats.coach ?? []).length === 0 && stats.hold === false,
  );
  await sleep(500);
  const callerQuietStart = backListenAt + 500;
  await sleep(300);
  const callerAfterCoach = analyze(callerRx(cc1, { since: callerQuietStart }).frames);
  const callerWholeCoach = analyze(callerRx(cc1, { since: coachAt }).frames, [TONE.caller, TONE.maya, TONE.priya]).filter((r) => r.at <= backListenAt + 500);
  check("caller never hears coach voice (1100) while Priya coaches",
    callerWholeCoach.length > 0 && allQuiet(callerWholeCoach, TONE.priya),
    summaryOf(callerWholeCoach, [TONE.maya, TONE.priya]));
  check("back to listening: coach tone is gone at once and caller still hears Maya",
    callerAfterCoach.length >= 5 && mostHave(callerAfterCoach, TONE.maya) && allQuiet(callerAfterCoach, TONE.priya) &&
    allQuiet(callerAfterCoach, TONE.caller),
    summaryOf(callerAfterCoach, [TONE.caller, TONE.maya, TONE.priya]));
  const mayaAfterCoach = analyze(wsFrames("agent1", { dir: "in", since: callerQuietStart, room: c1.id }));
  check("back to listening: Maya hears only caller",
    mayaAfterCoach.length >= 5 && mostHave(mayaAfterCoach, TONE.caller) && allQuiet(mayaAfterCoach, TONE.priya),
    summaryOf(mayaAfterCoach, [TONE.caller, TONE.priya]));

  // ---- Join from listening: all three talk.
  const joinPressAt = Date.now();
  const joinMicBefore = await micCalls("supervisor");
  await pages.supervisor.page.locator("section.supervision-session-bar button", { hasText: /^Join$/ }).first().click();
  const joined = await waitSession("main joined", c1.id, "agt_priya", (e) => e.mode === "join" && e.id === mainSessionId);
  check("joining keeps the session and asks for the microphone once for join",
    joined.entry.id === mainSessionId && (await micCalls("supervisor")) === joinMicBefore + 1,
    { session: joined.entry.id, micBefore: joinMicBefore, micCalls: await micCalls("supervisor") });
  const joinStats = await waitRelay("relay joined three", c1.id, (stats) =>
    sameSet(stats.talk, ["agt_maya", "agt_priya"]) && sameSet(stats.listen, []) &&
    (stats.coach ?? []).length === 0 && stats.hold === false,
  );
  check("relay has Maya and Priya talking together", sameSet(joinStats.talk, ["agt_maya", "agt_priya"]),
    { talk: joinStats.talk, listen: joinStats.listen });
  await until("all three tones present", async () => {
    const sup = analyze(wsFrames("supervisor", { dir: "in", since: joinPressAt, room: c1.id, socket: mainSock.socket }), [TONE.caller, TONE.maya, TONE.priya]);
    const caller = analyze(callerRx(cc1, { since: joinPressAt }).frames, [TONE.maya, TONE.priya]);
    const maya = analyze(wsFrames("agent1", { dir: "in", since: joinPressAt, room: c1.id }), [TONE.caller, TONE.priya]);
    return sup.slice(-6).length === 6 && mostHave(sup.slice(-6), TONE.caller) && mostHave(sup.slice(-6), TONE.maya) &&
      caller.slice(-6).length === 6 && mostHave(caller.slice(-6), TONE.maya) && mostHave(caller.slice(-6), TONE.priya) &&
      maya.slice(-6).length === 6 && mostHave(maya.slice(-6), TONE.caller) && mostHave(maya.slice(-6), TONE.priya);
  }, 6000, 40);
  const joinSampleAt = Date.now();
  await sleep(450);
  const supJoinRows = analyze(wsFrames("supervisor", { dir: "in", since: joinSampleAt, room: c1.id, socket: mainSock.socket }));
  const callerJoinRows = analyze(callerRx(cc1, { since: joinSampleAt }).frames);
  const mayaJoinRows = analyze(wsFrames("agent1", { dir: "in", since: joinSampleAt, room: c1.id }));
  check("joined: supervisor hears caller and Maya, not own voice",
    mostHave(supJoinRows, TONE.caller) && mostHave(supJoinRows, TONE.maya) && allQuiet(supJoinRows, TONE.priya),
    summaryOf(supJoinRows, [TONE.caller, TONE.maya, TONE.priya]));
  check("joined: caller hears Maya (750) and Priya (1100)",
    mostHave(callerJoinRows, TONE.maya) && mostHave(callerJoinRows, TONE.priya) &&
    allQuiet(callerJoinRows, TONE.caller) && allQuiet(callerJoinRows, TONE.luis),
    summaryOf(callerJoinRows, [TONE.caller, TONE.maya, TONE.priya]));
  check("joined: Maya hears caller and Priya",
    mostHave(mayaJoinRows, TONE.caller) && mostHave(mayaJoinRows, TONE.priya) && allQuiet(mayaJoinRows, TONE.maya),
    summaryOf(mayaJoinRows, [TONE.caller, TONE.maya, TONE.priya]));
  const joinUi = await pageText("supervisor");
  check("supervisor bar says On the call and everyone hears you",
    /On the call/.test(joinUi) && /Everyone hears you/.test(joinUi), joinUi.slice(0, 280));
  await waitText("agent1", "staff note joined", /Priya joined/);
  await shotRole("supervisor", "s4-joined", { wait: 200 });

  // ---- Back to listening from join: Priya's voice gone from caller at once.
  const leaveJoinAt = Date.now();
  await pages.supervisor.page.locator("section.supervision-session-bar button", { hasText: /^Listen$/ }).first().click();
  await waitSession("listen after join", c1.id, "agt_priya", (e) => e.mode === "listen" && e.id === mainSessionId);
  await waitRelay("relay listen after join", c1.id, (stats) =>
    sameSet(stats.talk, ["agt_maya"]) && sameSet(stats.listen, ["agt_priya"]) && stats.hold === false,
  );
  await sleep(500);
  const afterJoinQuietAt = leaveJoinAt + 500;
  await sleep(300);
  const callerAfterJoin = analyze(callerRx(cc1, { since: afterJoinQuietAt }).frames);
  const mayaAfterJoin = analyze(wsFrames("agent1", { dir: "in", since: afterJoinQuietAt, room: c1.id }));
  check("leave joined back to listening: caller's Priya voice is gone at once, Maya remains",
    callerAfterJoin.length >= 5 && mostHave(callerAfterJoin, TONE.maya) &&
    allQuiet(callerAfterJoin, TONE.priya) && allQuiet(callerAfterJoin, TONE.caller),
    summaryOf(callerAfterJoin, [TONE.caller, TONE.maya, TONE.priya]));
  check("leave joined back to listening: Maya hears only caller",
    mayaAfterJoin.length >= 5 && mostHave(mayaAfterJoin, TONE.caller) && allQuiet(mayaAfterJoin, TONE.priya),
    summaryOf(mayaAfterJoin, [TONE.caller, TONE.priya]));
  const supAfterJoin = analyze(wsFrames("supervisor", { dir: "in", since: afterJoinQuietAt, room: c1.id, socket: mainSock.socket }));
  check("listening after join still hears caller and Maya",
    supAfterJoin.length >= 5 && mostHave(supAfterJoin, TONE.caller) && mostHave(supAfterJoin, TONE.maya) &&
    allQuiet(supAfterJoin, TONE.priya), summaryOf(supAfterJoin, [TONE.caller, TONE.maya]));

  // Leaving join closes Priya's own history part with "Joined to help" chosen.
  await waitWrap("supervisor");
  const joinWrapUi = await pageText("supervisor");
  check("leaving join offers wrap-up with Joined to help chosen",
    /Joined to help/.test(joinWrapUi) && /Finish wrap-up/.test(joinWrapUi), joinWrapUi.slice(0, 280));
  await pages.supervisor.page.locator("form.notes button.primary").first().click();
  await waitUi("supervisor", "joined wrap-up closed", () => !document.querySelector("form.notes"), 12000);
  const afterWrapCall = await waitCall("Priya part saved Joined to help", c1.id, (call) =>
    (call.parts ?? []).some((p) =>
      p.agent_id === "agt_priya" && p.role === "joined_out_loud" &&
      p.ended_at != null && p.outcome === "Joined to help"),
  );
  const afterWrapSession = sessionOf(afterWrapCall, "agt_priya");
  check("saving the joined part keeps Priya listening in the same session",
    afterWrapSession && afterWrapSession.id === mainSessionId && afterWrapSession.mode === "listen",
    { session: afterWrapSession?.id, mode: afterWrapSession?.mode });
  await waitText("supervisor", "listening bar after wrap", /Only you can hear this/);

  // ---- Hold and resume: listening session survives, caller hears hold music.
  await pages.agent1.page.locator("section.callbar button", { hasText: /^Hold$/ }).first().click();
  const held = await waitCall("Call 1 held", c1.id, (call) => call.state === "held");
  const heldSession = sessionOf(held, "agt_priya");
  check("listening session stays active while the caller is on hold",
    heldSession && heldSession.id === mainSessionId && heldSession.mode === "listen",
    { state: held.state, session: heldSession?.id, mode: heldSession?.mode });
  const holdStats = await waitRelay("relay held", c1.id, (stats) =>
    stats.hold === true && sameSet(stats.listen, ["agt_priya"]) && sameSet(stats.talk, []),
  );
  check("relay holds caller with no talk sources while Priya listens",
    holdStats.hold === true && sameSet(holdStats.talk, []) && sameSet(holdStats.listen, ["agt_priya"]),
    { hold: holdStats.hold, talk: holdStats.talk, listen: holdStats.listen });
  await until("supervisor bar caller on hold", async () => {
    const txt = await pageText("supervisor");
    return /Caller is on hold/.test(txt);
  }, 10000, 100);
  const holdUi = await pageText("supervisor");
  check("supervisor bar hint says Caller is on hold", /Caller is on hold/.test(holdUi), holdUi.slice(0, 280));
  await shotRole("supervisor", "s6-caller-on-hold", { wait: 200 });
  const holdSampleAt = Date.now();
  await sleep(450);
  const supHoldRows = analyze(wsFrames("supervisor", { dir: "in", since: holdSampleAt, room: c1.id, socket: mainSock.socket }));
  const callerHoldRows = analyze(callerRx(cc1, { since: holdSampleAt }).frames);
  check("listening supervisor hears nothing new while caller is on hold",
    supHoldRows.length === 0 || (allQuiet(supHoldRows, TONE.caller) && allQuiet(supHoldRows, TONE.maya) && allQuiet(supHoldRows, TONE.priya)),
    { frames: supHoldRows.length, summary: summaryOf(supHoldRows, [TONE.caller, TONE.maya, TONE.priya]) });
  check("held caller still receives hold audio",
    callerHoldRows.length >= 8 && callerRx(cc1, { since: holdSampleAt }).frames.some((f) => rmsOf(f.pcm) >= 0.015),
    { frames: callerHoldRows.length });
  await pages.agent1.page.locator("section.callbar button", { hasText: /^Resume$/ }).first().click();
  const resumed = await waitCall("Call 1 resumed", c1.id, (call) => call.state === "bridged");
  check("resume keeps the same listening session",
    sessionOf(resumed, "agt_priya")?.id === mainSessionId, { session: sessionOf(resumed, "agt_priya")?.id });
  await waitRelay("relay resumed", c1.id, (stats) =>
    stats.hold === false && sameSet(stats.talk, ["agt_maya"]) && sameSet(stats.listen, ["agt_priya"]),
  );
  const resumeAt = Date.now();
  await until("tones back after resume", async () => {
    const sup = analyze(wsFrames("supervisor", { dir: "in", since: resumeAt, room: c1.id, socket: mainSock.socket }), [TONE.caller, TONE.maya]);
    const caller = analyze(callerRx(cc1, { since: resumeAt }).frames, [TONE.maya]);
    return sup.slice(-6).length === 6 && mostHave(sup.slice(-6), TONE.caller) && mostHave(sup.slice(-6), TONE.maya) &&
      caller.slice(-6).length === 6 && mostHave(caller.slice(-6), TONE.maya);
  }, 6000, 40);
  check("resume restores caller and staff tones to the listener and caller hears Maya", true);

  // ---- Handover to Luis while Priya keeps listening.
  await setStatus("agent2", "agt_luis", "Available");
  await setMicTone("agent2", TONE.luis);
  await pages.agent1.page.locator("section.callbar button", { hasText: "Transfer" }).first().click();
  await pages.agent1.page.locator('input[aria-label="Find a person or line"]').waitFor({ state: "visible", timeout: 10000 });
  await pages.agent1.page.locator("label.pick", { hasText: "Luis Ortega" }).first().click();
  await pages.agent1.page.locator("button", { hasText: /^Send straight$/ }).first().click();
  await waitCall("transfer offered to Luis", c1.id, (call) =>
    call.transfer?.target?.id === "agt_luis" && ["offering", "accepting"].includes(call.transfer?.state),
  );
  check("listening session stays while transfer is offered",
    sessionOf(await getCall(c1.id), "agt_priya")?.id === mainSessionId);
  await pages.agent2.page.locator("section.callbar button.answer").first().waitFor({ state: "visible", timeout: 12000 });
  await pages.agent2.page.locator("section.callbar button.answer").first().click();
  const handed = await waitCall("Call 1 handed over to Luis", c1.id, (call) =>
    call.agent_id === "agt_luis" && call.state === "bridged" &&
    (call.parts ?? []).some((p) => p.agent_id === "agt_maya" && p.ended_at != null && p.end_reason === "handed_off"),
  );
  const handedSession = sessionOf(handed, "agt_priya");
  check("handover keeps Priya listening in the same session",
    handedSession && handedSession.id === mainSessionId && handedSession.mode === "listen" && handedSession.state === "active",
    { session: handedSession?.id, mode: handedSession?.mode });
  const handoverAt = Date.now();
  const handoverStats = await waitRelay("relay handover talk Luis", c1.id, (stats) =>
    sameSet(stats.talk, ["agt_luis"]) && sameSet(stats.listen, ["agt_priya"]) && stats.hold === false,
  );
  check("after handover relay talk is Luis and Priya still listens",
    sameSet(handoverStats.talk, ["agt_luis"]) && sameSet(handoverStats.listen, ["agt_priya"]));
  await until("listener hears caller and Luis", async () => {
    const sup = analyze(wsFrames("supervisor", { dir: "in", since: handoverAt, room: c1.id, socket: mainSock.socket }), [TONE.caller, TONE.luis, TONE.maya]);
    const caller = analyze(callerRx(cc1, { since: handoverAt }).frames, [TONE.luis, TONE.maya, TONE.priya]);
    return sup.slice(-6).length === 6 && mostHave(sup.slice(-6), TONE.caller) && mostHave(sup.slice(-6), TONE.luis) &&
      caller.slice(-6).length === 6 && mostHave(caller.slice(-6), TONE.luis);
  }, 6000, 40);
  const handoverSampleAt = Date.now();
  await sleep(450);
  const supHandRows = analyze(wsFrames("supervisor", { dir: "in", since: handoverSampleAt, room: c1.id, socket: mainSock.socket }));
  const callerHandRows = analyze(callerRx(cc1, { since: handoverSampleAt }).frames);
  check("listening supervisor now hears caller (300) and Luis (1400), not Maya",
    mostHave(supHandRows, TONE.caller) && mostHave(supHandRows, TONE.luis) && allQuiet(supHandRows, TONE.maya) && allQuiet(supHandRows, TONE.priya),
    summaryOf(supHandRows, [TONE.caller, TONE.maya, TONE.luis]));
  check("caller hears Luis only after handover",
    mostHave(callerHandRows, TONE.luis) && allQuiet(callerHandRows, TONE.maya) && allQuiet(callerHandRows, TONE.priya),
    summaryOf(callerHandRows, [TONE.luis, TONE.maya, TONE.priya]));

  // Maya saves Transferred; then caller hangs up, ending Priya's session.
  await saveOutcome("agent1", "Transferred");
  await waitState("Maya free after Transferred", (state) => {
    const call = callIn(state, c1.id);
    const part = (call?.parts ?? []).find((p) => p.agent_id === "agt_maya");
    const agent = state.snapshot?.agents?.find((a) => a.id === "agt_maya");
    return part?.outcome === "Transferred" && part?.recorded_at && agent?.status === "Available";
  }, 15000, 80);
  simulateHangup(cc1);
  await waitCall("Call 1 ended by caller", c1.id, (call) => call.state === "ended" && !(call.supervision ?? []).length);
  const mainEndedRow = await waitAudit("main session call_ended row", mainSessionId, "supervision.ended", "call_ended");
  check("caller hangup ends listening with one supervision.ended call_ended row",
    detailOf(mainEndedRow).mode === "listen" && mainEndedRow.resource === c1.id,
    { detail: mainEndedRow.detail, resource: mainEndedRow.resource });
  await saveOutcome("agent2", "Resolved");
  const finishedCall = await waitFinished(c1.id, "Call 1 saved Resolved and Luis free", "agt_luis");
  const partOutcome = (agentId) => (finishedCall.parts ?? []).find((p) => p.agent_id === agentId)?.outcome;
  check("Call 1 finished Resolved with Luis as owner and every part recorded",
    finishedCall.disposition === "Resolved" && finishedCall.agent_id === "agt_luis" &&
    (finishedCall.parts ?? []).every((p) => p.recorded_at && p.outcome) &&
    partOutcome("agt_maya") === "Transferred" &&
    partOutcome("agt_luis") === "Resolved" &&
    partOutcome("agt_priya") === "Joined to help",
    (finishedCall.parts ?? []).map((p) => [p.agent_id, p.role, p.end_reason, p.outcome]));

  // ================= Answer latency with and without a listener =================
  async function measureAnswer(phone, label) {
    const call = await ringAgent(phone, "agt_luis");
    await pages.agent2.page.locator("section.callbar button.answer").first().waitFor({ state: "visible", timeout: 12000 });
    const pressAt = Date.now();
    await pages.agent2.page.locator("section.callbar button.answer").first().click();
    const state = await waitState(`${label} bridged`, (s) => {
      const c = callIn(s, call.callId);
      return c && c.state === "bridged" && c.connected_at ? s : null;
    }, 15000, 20);
    const elapsedMs = Date.now() - pressAt;
    const c = callIn(state, call.callId);
    check(`${label}: Luis answered and bridged`, c.agent_id === "agt_luis" && c.state === "bridged",
      { ms: elapsedMs, id: call.callId });
    simulateHangup(call.cc);
    await waitCall(`${label} ended`, call.callId, (c2) => c2.state === "ended");
    await saveOutcome("agent2", "Resolved");
    await waitFinished(call.callId, `${label} disposed`, "agt_luis");
    return elapsedMs;
  }
  function latencyReport(values) {
    return { trials: values, medianMs: Math.round(median(values)), slowestMs: Math.max(...values) };
  }

  // Anchor call with Maya answered and Priya listening on another call.
  await setStatus("agent1", "agt_maya", "Available");
  await setStatus("agent2", "agt_luis", "Away");
  const anchor = await ringAgent(day.CALLERS[1], "agt_maya", { tone: TONE.caller });
  await pages.agent1.page.locator("section.callbar button.answer").first().waitFor({ state: "visible", timeout: 12000 });
  await pages.agent1.page.locator("section.callbar button.answer").first().click();
  await waitCall("anchor bridged", anchor.callId, (c) => c.state === "bridged" && c.agent_id === "agt_maya");
  await waitRelay("anchor relay Maya", anchor.callId, (stats) =>
    sameSet(stats.talk, ["agt_maya"]) && stats.hold === false &&
    (stats.browsers ?? []).some((b) => b.user === "agt_maya" && b.socket != null),
  );
  await waitUi("supervisor", "anchor live row", (id) => Boolean(document.querySelector(`section.supervision-live tr[data-call="${id}"] button`)), 12000, anchor.callId);
  await liveRowButton("supervisor", anchor.callId, "Listen").click();
  const anchorListen = await waitSession("anchor listener active", anchor.callId, "agt_priya");
  const anchorSessionId = planSession(anchorListen.entry.id, anchor.callId, "agt_priya", "left");
  ALL_SESSIONS.push({ id: anchorSessionId, callId: anchor.callId, supervisor: "agt_priya", reason: "left", label: "anchor" });
  await waitRelay("anchor relay listening", anchor.callId, (stats) =>
    sameSet(stats.listen, ["agt_priya"]) && sameSet(stats.talk, ["agt_maya"]) && stats.hold === false,
  );
  await setStatus("agent2", "agt_luis", "Available");
  const withListener = [];
  for (let i = 0; i < 3; i += 1) {
    const still = await waitState(`anchor still listening ${i + 1}`, (s) => {
      const c = callIn(s, anchor.callId);
      const entry = sessionOf(c, "agt_priya");
      return entry?.id === anchorSessionId && entry.state === "active" && c.state === "bridged" ? c : null;
    }, 5000, 80);
    check(`with-listener trial ${i + 1}: anchor listener still active`, still.id === anchor.callId);
    withListener.push(await measureAnswer(day.CALLERS[2 + i], `answer with listener ${i + 1}`));
  }
  await pages.supervisor.page.locator("section.supervision-session-bar button", { hasText: "Leave" }).first().click();
  await waitNoSession("anchor listener left", anchor.callId, "agt_priya");
  await waitAudit("anchor ended left row", anchorSessionId, "supervision.ended", "left");
  simulateHangup(anchor.cc);
  await waitCall("anchor ended", anchor.callId, (c) => c.state === "ended");
  await saveOutcome("agent1", "Resolved");
  await waitFinished(anchor.callId, "anchor disposed", "agt_maya");
  await setStatus("agent1", "agt_maya", "Away");
  const withoutListener = [];
  for (let i = 0; i < 3; i += 1) {
    withoutListener.push(await measureAnswer(day.CALLERS[5 + i], `answer without listener ${i + 1}`));
  }
  const withReport = latencyReport(withListener);
  const withoutReport = latencyReport(withoutListener);
  note("answer click to bridged: with a listener on another call", withReport);
  note("answer click to bridged: without a listener", withoutReport);
  check("answer latency stays prompt with and without a listener on another call",
    withReport.medianMs <= 3000 && withReport.slowestMs <= 5000 &&
    withoutReport.medianMs <= 3000 && withoutReport.slowestMs <= 5000,
    { withListener: withReport, withoutListener: withoutReport });

  // ================= Call 2: two listeners, offer, access removed, tab closed =================
  await startPhone("supervisor2");
  const owenMicBase = await micCalls("supervisor2");
  const priyaMicBase = await micCalls("supervisor");
  await gotoPage("supervisor2", "#operations", "Supervisor");
  await setStatus("agent1", "agt_maya", "Available");
  await setStatus("agent2", "agt_luis", "Away");
  await setStatus("supervisor2", "agt_owen", "Away");
  await gotoPage("supervisor", "#operations", "Supervisor");

  const call2 = await ringAgent(day.CALLERS[8], "agt_maya", { tone: TONE.caller });
  const cc2 = call2.cc;
  await setMicTone("agent1", TONE.maya);
  await pages.agent1.page.locator("section.callbar button.answer").first().waitFor({ state: "visible", timeout: 12000 });
  await pages.agent1.page.locator("section.callbar button.answer").first().click();
  const c2 = await waitCall("Call 2 bridged with Maya", call2.callId,
    (call) => call.state === "bridged" && call.agent_id === "agt_maya" && call.connected_at);
  await waitRelay("Call 2 relay Maya", c2.id, (stats) =>
    sameSet(stats.talk, ["agt_maya"]) && stats.hold === false &&
    (stats.browsers ?? []).some((b) => b.user === "agt_maya" && b.socket != null),
  );
  await waitUi("supervisor", "Call 2 live row", (id) => Boolean(document.querySelector(`section.supervision-live tr[data-call="${id}"] button`)), 12000, c2.id);
  await waitUi("supervisor2", "Call 2 live row", (id) => Boolean(document.querySelector(`section.supervision-live tr[data-call="${id}"] button`)), 12000, c2.id);
  await liveRowButton("supervisor", c2.id, "Listen").click();
  const p2 = await waitSession("Priya listening Call 2", c2.id, "agt_priya");
  const p2Session = planSession(p2.entry.id, c2.id, "agt_priya", "tab_closed");
  ALL_SESSIONS.push({ id: p2Session, callId: c2.id, supervisor: "agt_priya", reason: "tab_closed", label: "priya-call-2" });
  await liveRowButton("supervisor2", c2.id, "Listen").click();
  const o2 = await waitSession("Owen listening Call 2", c2.id, "agt_owen");
  const o2Session = planSession(o2.entry.id, c2.id, "agt_owen", "access_removed");
  ALL_SESSIONS.push({ id: o2Session, callId: c2.id, supervisor: "agt_owen", reason: "access_removed", label: "owen-call-2" });
  check("second supervisor listens without asking for another microphone",
    p2.entry.id !== o2.entry.id && (await micCalls("supervisor")) === priyaMicBase &&
    (await micCalls("supervisor2")) === owenMicBase,
    { priya: { base: priyaMicBase, now: await micCalls("supervisor") }, owen: { base: owenMicBase, now: await micCalls("supervisor2") } });
  const bothRelay = await waitRelay("relay both listeners", c2.id, (stats) =>
    sameSet(stats.talk, ["agt_maya"]) && sameSet(stats.listen, ["agt_priya", "agt_owen"]) &&
    stats.hold === false && (stats.browsers ?? []).filter((b) => ["agt_priya", "agt_owen"].includes(b.user) && b.socket != null).length === 2,
  );
  check("relay has both Priya and Owen listening on Call 2",
    sameSet(bothRelay.listen, ["agt_priya", "agt_owen"]), { listen: bothRelay.listen, talk: bothRelay.talk });
  const bothAt = Date.now();
  const p2Sock = wsSocketInfo("supervisor", c2.id).filter((s) => s.openedAt >= bothAt - 5000).pop();
  const o2Sock = wsSocketInfo("supervisor2", c2.id).filter((s) => s.openedAt >= bothAt - 5000).pop();
  await until("both listeners hear caller and Maya", async () => {
    const priya = analyze(wsFrames("supervisor", { dir: "in", since: bothAt, room: c2.id, socket: p2Sock?.socket }));
    const owen = analyze(wsFrames("supervisor2", { dir: "in", since: bothAt, room: c2.id, socket: o2Sock?.socket }));
    const ok = (rows) => rows.length >= 8 &&
      mostHave(rows.slice(-6), TONE.caller) && mostHave(rows.slice(-6), TONE.maya) &&
      allQuiet(rows.slice(-6), TONE.priya) && allQuiet(rows.slice(-6), TONE.luis);
    return ok(priya) && ok(owen);
  }, 6000, 40);
  const bothSampleAt = Date.now();
  await sleep(400);
  const priyaCall2Rows = analyze(wsFrames("supervisor", { dir: "in", since: bothSampleAt, room: c2.id, socket: p2Sock?.socket }));
  const owenCall2Rows = analyze(wsFrames("supervisor2", { dir: "in", since: bothSampleAt, room: c2.id, socket: o2Sock?.socket }));
  check("second supervisor Owen also hears caller and Maya while listening",
    mostHave(owenCall2Rows, TONE.caller) && mostHave(owenCall2Rows, TONE.maya) &&
    allQuiet(owenCall2Rows, TONE.priya) && allQuiet(owenCall2Rows, TONE.luis),
    summaryOf(owenCall2Rows, [TONE.caller, TONE.maya, TONE.priya, TONE.luis]));
  check("first supervisor Priya keeps hearing caller and Maya on Call 2",
    mostHave(priyaCall2Rows, TONE.caller) && mostHave(priyaCall2Rows, TONE.maya),
    summaryOf(priyaCall2Rows, [TONE.caller, TONE.maya]));
  await waitText("agent1", "staff note two listeners", /Priya Shah and Owen Blake are listening/);
  check("Maya's staff bar names both listening supervisors",
    /Priya Shah and Owen Blake are listening/.test(await pageText("agent1")));

  // Listening supervisor stays Available and is never offered a waiting call.
  await setStatus("supervisor2", "agt_owen", "Available");
  check("Owen stays Available while listening", (await snapshot()).agents?.find((a) => a.id === "agt_owen")?.status === "Available");
  const call3Phone = "+12028675395";
  const call3Fake = inbound(call3Phone);
  const cc3 = call3Fake.call_control_id;
  await waitGather(cc3);
  pressDigits(cc3, "1");
  const call3 = await waitState("Call 3 queues because no free agent", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.caller_number === call3Phone);
    return call && call.queue_id === "q_intake" && call.state === "queued" ? call : null;
  }, 15000, 80);
  await sleep(900);
  const snapWhileQueued = await snapshot();
  const call3Now = snapWhileQueued.calls?.find((c) => c.id === call3.id);
  check("listening supervisor is offered no call while Available",
    call3Now && call3Now.offered_agent_id !== "agt_owen" && call3Now.agent_id !== "agt_owen" &&
    call3Now.state === "queued",
    { state: call3Now?.state, offered: call3Now?.offered_agent_id ?? null, agent: call3Now?.agent_id ?? null });
  check("listening supervisor still shows no incoming call offer",
    (await pages.supervisor2.page.locator("section.callbar button.answer").count()) === 0);
  check("Call 2 supervision still active for both listeners while Call 3 waits",
    sessionOf(snapWhileQueued.calls?.find((c) => c.id === c2.id), "agt_owen")?.id === o2Session &&
    sessionOf(snapWhileQueued.calls?.find((c) => c.id === c2.id), "agt_priya")?.id === p2Session);

  // Access removed during listening: Owen's role becomes agent.
  const people = await apiGet("/api/people");
  const owenPerson = (people.people ?? []).find((p) => p.username === "owen" || p.display_name === "Owen Blake");
  check("Owen person found for role change", Boolean(owenPerson?.id), { id: owenPerson?.id });
  const roleChange = await apiPost("/api/people", { kind: "role", person_id: owenPerson.id, role: "agent" });
  check("admin role change drops Owen's supervision",
    roleChange.ok && (roleChange.data?.dropped_supervision_ids ?? []).includes("agt_owen"),
    { status: roleChange.status, dropped: roleChange.data?.dropped_supervision_ids });
  const owenGone = await waitState("Owen dropped from Call 2", (state) => {
    const call = callIn(state, c2.id);
    const entry = sessionOf(call, "agt_owen");
    return call && !entry ? call : null;
  }, 15000, 80);
  check("Priya keeps listening after Owen loses access",
    sessionOf(owenGone, "agt_priya")?.id === p2Session && sessionOf(owenGone, "agt_priya")?.mode === "listen");
  const owenEndRow = await waitAudit("Owen access_removed row", o2Session, "supervision.ended", "access_removed");
  check("access removal writes one supervision.ended access_removed row",
    owenEndRow.resource === c2.id && detailOf(owenEndRow).mode === "listen", owenEndRow.detail);
  await waitRelay("relay only Priya listening after removal", c2.id, (stats) =>
    sameSet(stats.listen, ["agt_priya"]) && sameSet(stats.talk, ["agt_maya"]) && stats.hold === false,
  );
  const removedAt = Date.now();
  await waitUi("supervisor2", "Owen listening bar gone", () => !document.querySelector("section.supervision-session-bar"), 12000);
  await sleep(550);
  const owenAfter = analyze(wsFrames("supervisor2", { dir: "in", since: removedAt + 400, room: c2.id, socket: o2Sock?.socket }));
  check("removed listener receives no more Call 2 sound and Priya still hears caller and Maya",
    (owenAfter.length === 0 || allQuiet(owenAfter, TONE.maya) && allQuiet(owenAfter, TONE.caller)) &&
    (await micCalls("supervisor2")) === owenMicBase,
    { owenFrames: owenAfter.length });
  const priyaAfterRemovalAt = Date.now();
  await sleep(400);
  const priyaAfterRemoval = analyze(wsFrames("supervisor", { dir: "in", since: priyaAfterRemovalAt, room: c2.id, socket: p2Sock?.socket }));
  check("Priya unaffected by Owen's removed access",
    mostHave(priyaAfterRemoval, TONE.caller) && mostHave(priyaAfterRemoval, TONE.maya),
    summaryOf(priyaAfterRemoval, [TONE.caller, TONE.maya]));
  await setStatus("supervisor2", "agt_owen", "Away").catch(() => {});

  // Tab closed while listening: Priya's page closes, server gets staff_lost.
  const closeAt = Date.now();
  await pages.supervisor.page.close();
  const closeCall = await waitState("Priya session gone after tab close", (state) => {
    const call = callIn(state, c2.id);
    return call && !(call.supervision ?? []).length ? call : null;
  }, 15000, 100);
  check("closing the tab leaves Call 2 live with Maya", closeCall.state === "bridged" && closeCall.agent_id === "agt_maya");
  const closedRow = await waitAudit("tab_closed ended row", p2Session, "supervision.ended", "tab_closed");
  check("tab close writes one supervision.ended tab_closed row",
    closedRow.resource === c2.id && detailOf(closedRow).mode === "listen", closedRow.detail);
  await waitRelay("relay no listener after tab close", c2.id, (stats) =>
    sameSet(stats.listen, []) && sameSet(stats.talk, ["agt_maya"]) && stats.hold === false,
  );
  const afterCloseAt = Date.now();
  await sleep(450);
  const callerAfterClose = analyze(callerRx(cc2, { since: afterCloseAt }).frames);
  const mayaAfterClose = analyze(wsFrames("agent1", { dir: "in", since: afterCloseAt, room: c2.id }));
  check("caller and staff are unaffected when the listening tab closes",
    callerAfterClose.length >= 5 && mostHave(callerAfterClose, TONE.maya) && allQuiet(callerAfterClose, TONE.priya) &&
    mayaAfterClose.length >= 5 && mostHave(mayaAfterClose, TONE.caller) && allQuiet(mayaAfterClose, TONE.priya),
    { caller: summaryOf(callerAfterClose, [TONE.maya, TONE.priya]), maya: summaryOf(mayaAfterClose, [TONE.caller, TONE.priya]) });

  // Clean up Call 2 and the waiting Call 3.
  simulateHangup(cc2);
  await waitCall("Call 2 ended", c2.id, (call) => call.state === "ended");
  await saveOutcome("agent1", "Resolved");
  await waitFinished(c2.id, "Call 2 saved Resolved");
  simulateHangup(cc3);
  await waitState("Call 3 caller hung up", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === call3.id);
    return !call || ["ended", "cancelled"].includes(call.state);
  }, 15000, 80);
  check("waiting Call 3 cleaned up without ever being offered to Owen", true);

  // ================= Audit rows: one start and one end per session =================
  const allAudits = await auditEntries();
  const superv = allAudits.filter((r) => String(r.action || "").startsWith("supervision."));
  const starts = new Map();
  const ends = new Map();
  const modes = new Map();
  for (const row of superv) {
    const d = detailOf(row);
    const sid = d.session;
    if (!sid) continue;
    if (row.action === "supervision.started") {
      if (!starts.has(sid)) starts.set(sid, []);
      starts.get(sid).push(row);
    } else if (row.action === "supervision.ended") {
      if (!ends.has(sid)) ends.set(sid, []);
      ends.get(sid).push(row);
    } else if (row.action === "supervision.mode_changed") {
      if (!modes.has(sid)) modes.set(sid, []);
      modes.get(sid).push(row);
    }
  }
  const expectedIds = new Set(ALL_SESSIONS.map((s) => s.id));
  const problems = [];
  for (const session of ALL_SESSIONS) {
    const startRows = starts.get(session.id) ?? [];
    const endRows = ends.get(session.id) ?? [];
    if (startRows.length !== 1) problems.push({ session: session.id, label: session.label, starts: startRows.length });
    if (endRows.length !== 1) problems.push({ session: session.id, label: session.label, ends: endRows.length });
    if (startRows[0]) {
      if (startRows[0].resource !== session.callId) problems.push({ session: session.id, startResource: startRows[0].resource });
      if (detailOf(startRows[0]).mode !== "listen") problems.push({ session: session.id, startMode: detailOf(startRows[0]).mode });
      if (startRows[0].user_id !== `person_${session.supervisor.replace("agt_", "")}`) {
        problems.push({ session: session.id, startUser: startRows[0].user_id });
      }
    }
    if (endRows[0]) {
      if (endRows[0].resource !== session.callId) problems.push({ session: session.id, endResource: endRows[0].resource });
      if (detailOf(endRows[0]).reason !== session.reason) problems.push({ session: session.id, reason: detailOf(endRows[0]).reason, want: session.reason });
      if (detailOf(endRows[0]).mode !== "listen") problems.push({ session: session.id, endMode: detailOf(endRows[0]).mode });
    }
  }
  for (const sid of starts.keys()) if (!expectedIds.has(sid)) problems.push({ session: sid, unexpectedStart: true });
  for (const sid of ends.keys()) if (!expectedIds.has(sid)) problems.push({ session: sid, unexpectedEnd: true });
  check("exactly one supervision.started and one supervision.ended row per session",
    problems.length === 0, { sessions: ALL_SESSIONS.length, starts: starts.size, ends: ends.size, problems });
  // /api/audit lists newest first; reverse into the order they happened.
  const mainModes = [...(modes.get(mainSessionId) ?? [])].reverse().map((r) => `${detailOf(r).from}->${detailOf(r).to}`);
  check("mode changes for the main session are logged in order",
    JSON.stringify(mainModes) === JSON.stringify(["listen->coach", "coach->listen", "listen->join", "join->listen"]),
    { mainModes });
  note("supervision audit rows", {
    sessions: ALL_SESSIONS.length,
    started: [...starts.values()].reduce((n, v) => n + v.length, 0),
    ended: [...ends.values()].reduce((n, v) => n + v.length, 0),
    modeChanged: [...modes.values()].reduce((n, v) => n + v.length, 0),
  });
  expectAudit.push(
    { action: "supervision.started", userId: "person_priya" },
    { action: "supervision.mode_changed", userId: "person_priya" },
    { action: "supervision.ended", userId: "person_priya" },
    { action: "supervision.started", userId: "person_owen" },
    { action: "supervision.ended", userId: "person_owen" },
    { action: "call.saveOutcome", userId: "person_maya" },
    { action: "call.saveOutcome", userId: "person_luis" },
  );
  await sleep(150);
}
