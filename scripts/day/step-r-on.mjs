// Point 3: with transfers and busy lines both ON, after the site and relay
// restart with all calls finished, verify Transfer and line limits appear and
// work once.
const WORK_TITLE = "My work · Contact Center";
const SETUP_TITLE = "Setup · Contact Center";

const sameSet = (a, b) => {
  const x = [...new Set(a ?? [])].sort();
  const y = [...new Set(b ?? [])].sort();
  return x.length === y.length && x.every((v, i) => v === y[i]);
};

export async function runSwitchOn(day) {
  const {
    check, until, sleep, pages, CALLERS,
    inbound, pressDigits, waitGather, simulateHangup,
    waitState, snapshot, apiState, apiPost, finishedState,
    safeRoomStats, pageText, waitUi, waitIdle, clickRole, gotoPage,
    startPhone, setStatus, reloadAll, restartRelay, restartNext, setNextEnv,
    ignoreConsoleError, shotBoth, expectAudit,
  } = day;

  async function waitRelay(label, callId, pred, timeout = 15000) {
    return until(label, async () => {
      const stats = await safeRoomStats(callId);
      return stats && pred(stats) ? stats : null;
    }, timeout, 100);
  }
  async function waitText(role, label, re, timeout = 15000) {
    return until(`${role} ${label}`, async () => {
      const text = await pageText(role);
      return re.test(text) ? text : null;
    }, timeout, 120);
  }
  async function waitPhoneReady(role, timeout = 25000) {
    const { page } = pages[role];
    const chip = () => page.evaluate(() => document.querySelector("button.sp-chip")?.getAttribute("data-status") || "");
    if ((await chip()) !== "ready") {
      const st = await chip();
      if (["idle", "mic-blocked", "no-mic", "other-tab", ""].includes(st)) {
        await startPhone(role).catch(() => {});
      }
    }
    return until(`${role} phone ready`, async () => (await chip()) === "ready", timeout, 150);
  }
  async function setStatusSafe(role, agentId, status) {
    await gotoPage(role, "#work", WORK_TITLE);
    await setStatus(role, agentId, status);
  }
  async function dial(phone, digit) {
    const fakeCall = inbound(phone);
    const cc = fakeCall.call_control_id;
    await waitGather(cc);
    await pressDigits(cc, digit);
    return cc;
  }
  function waitQueued(phone, lineId, timeout = 15000) {
    return waitState(`queued ${phone} on ${lineId}`, (state) => {
      const call = (state.snapshot?.calls ?? []).find(
        (c) => c.caller_number === phone && c.state === "queued" && c.queue_id === lineId,
      );
      return call || null;
    }, timeout, 100);
  }
  function ignoreRestartNoise() {
    for (const role of Object.keys(pages)) {
      for (const needle of [
        "ERR_CONNECTION_REFUSED", "ERR_CONNECTION_RESET", "ERR_CONNECTION_CLOSED",
        "ERR_INCOMPLETE_CHUNKED_ENCODING", "ERR_EMPTY_RESPONSE", "Failed to fetch",
        "status of 401", "status of 403", "Load failed", "WebSocket", "websocket",
      ]) {
        ignoreConsoleError(role, needle);
      }
    }
  }

  // ===== Both switches ON: all calls are finished first =====
  const pre = await snapshot();
  const preOpen = (pre.calls ?? []).filter((c) => !["ended", "cancelled"].includes(c.state));
  check("all calls are finished before the switches turn on", preOpen.length === 0,
    preOpen.map((c) => ({ id: c.id, state: c.state })));

  setNextEnv({ CC_TRANSFERS: "1", CC_BUSY_LINES: "1", CC_CALLBACKS: "1" });
  const relayRestart = await restartRelay();
  const nextRestart = await restartNext();
  ignoreRestartNoise();
  check("relay restarts with both switches on", relayRestart.ok === true, relayRestart);
  check("site restarts with both switches on", nextRestart.ok === true, nextRestart);
  await reloadAll();
  ignoreRestartNoise();

  const stOn = await apiState();
  check("site reports transfers and busy lines are on",
    stOn.transfersEnabled === true && stOn.busyLinesEnabled === true,
    { transfers: stOn.transfersEnabled, busyLines: stOn.busyLinesEnabled, mode: stOn.mode });

  // Bring the phones back and put everyone Away for the line limit check.
  for (const role of ["supervisor", "agent1", "agent2"]) await waitPhoneReady(role);
  await setStatusSafe("supervisor", "agt_priya", "Away");
  await setStatusSafe("agent1", "agt_maya", "Away");
  await setStatusSafe("agent2", "agt_luis", "Away");

  // ===== Line limits appear in Setup and work once =====
  await gotoPage("admin", "#setup", SETUP_TITLE);
  await waitUi("admin", "line limit forms shown", () => document.querySelectorAll("section.lines-limits").length >= 3, 15000);
  const limitsInfo = await pages.admin.page.evaluate(() => {
    const forms = Array.from(document.querySelectorAll("section.lines-limits"));
    const txt = (document.body?.innerText || "").replace(/\s+/g, " ");
    return {
      count: forms.length,
      hasLongestWait: /Longest wait, minutes/i.test(txt),
      hasMostWaiters: /Most callers allowed to wait/i.test(txt),
      names: forms.map((f) => (f.querySelector("h2")?.textContent || "").trim()),
      saveButtons: forms.filter((f) => Array.from(f.querySelectorAll("button"))
        .some((b) => /^Save line$/i.test((b.textContent || "").trim()))).length,
    };
  });
  check("Setup shows line limits with Save line when busy lines are on",
    limitsInfo.count >= 3 && limitsInfo.hasLongestWait && limitsInfo.hasMostWaiters &&
    limitsInfo.names.some((n) => /General Support/.test(n)) && limitsInfo.saveButtons >= 3,
    limitsInfo);
  await shotBoth("admin", "r-on-line-limits", { scrollSelector: "section.lines-limits", wait: 220 });

  const afterHours = "The intake line is closed. Press 1 to leave a callback.";
  const intakeForm = pages.admin.page.locator("section.lines-limits")
    .filter({ hasText: "General Support" }).first();
  await intakeForm.locator('select[aria-label="Days"]').selectOption("everyday");
  await intakeForm.locator('input[aria-label="Opens"]').fill("00:00");
  await intakeForm.locator('input[aria-label="Closes"]').fill("23:59");
  await intakeForm.locator('select[aria-label="Time zone"]').selectOption("UTC");
  await intakeForm.locator('label:has-text("After-hours message") input').fill(afterHours);
  await intakeForm.locator('label:has-text("Most callers allowed to wait") input').fill("1");
  await intakeForm.locator('button:has-text("Save line")').click();
  await until("saved line message", async () => {
    const txt = await intakeForm.innerText().catch(() => "");
    return /Saved\. Used on the next call\./.test(txt);
  }, 12000, 120);
  const savedLine = await waitState("intake line limits applied", (state) => {
    const q = (state.snapshot?.queues ?? []).find((l) => l.id === "q_intake");
    return q && Number(q.max_waiting) === 1 && Array.isArray(q.business_hours?.days) &&
      q.business_hours.days.length === 7 && q.business_hours.open === "00:00" &&
      q.business_hours.close === "23:59" && q.business_hours.timezone === "UTC" &&
      q.after_hours_message === afterHours ? q : null;
  }, 10000, 100);
  check("line limits save from Setup and apply to the intake line",
    Number(savedLine.max_waiting) === 1 && savedLine.after_hours_message === afterHours,
    { max_waiting: savedLine.max_waiting, after_hours_message: savedLine.after_hours_message });
  expectAudit.push({ action: "lines.save_settings" });

  // All staff are Away, so caller one waits on the limited line and caller
  // two reaches the full line: line_full, callback offer, closing, then ends.
  const waitingPhone = CALLERS[5];
  const fullPhone = CALLERS[8];
  const waitCc = await dial(waitingPhone, "1");
  const waitingCall = await waitQueued(waitingPhone, "q_intake");
  check("first caller waits on the limited line while all staff are Away",
    waitingCall.state === "queued" && waitingCall.queue_id === "q_intake", waitingCall.id);

  await dial(fullPhone, "1");
  const fullCall = await waitState("full line call recorded", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.caller_number === fullPhone);
    return call || null;
  }, 15000, 80);
  const sayStats = await until("full line says line_full", async () => {
    const stats = await safeRoomStats(fullCall.id);
    return stats && Array.isArray(stats.say) && stats.say.includes("line_full") ? stats : null;
  }, 8000, 60);
  check("full line says line_full then offer then closing",
    JSON.stringify(sayStats.say) === JSON.stringify(["line_full", "callback_offer", "closing"]),
    sayStats.say);
  await until("full line call ended", async () => {
    const snap = await snapshot();
    const call = (snap.calls ?? []).find((c) => c.id === fullCall.id);
    return !call || call.state === "ended";
  }, 12000, 120);
  const snapAfterFull = await snapshot();
  const stillWaiting = (snapAfterFull.calls ?? [])
    .find((c) => c.id === waitingCall.id && c.state === "queued" && c.queue_id === "q_intake");
  check("full line keeps the first caller waiting and creates no callback",
    Boolean(stillWaiting) &&
    !(snapAfterFull.callbacks ?? []).some((c) => c.phone === fullPhone) &&
    (snapAfterFull.calls ?? []).filter((c) => c.state === "queued").length === 1,
    {
      callbacks: (snapAfterFull.callbacks ?? []).map((c) => c.phone),
      waiting: (snapAfterFull.calls ?? []).filter((c) => c.state === "queued").length,
    });

  simulateHangup(waitCc, "normal_clearing");
  await until("limited line caller ended", async () => {
    const snap = await snapshot();
    return !(snap.calls ?? []).some((c) => c.state === "queued" || (c.id === waitingCall.id && c.state !== "ended"));
  }, 12000, 120);

  const resetLine = await apiPost("/api/lines", {
    lineId: "q_intake",
    settings: { business_hours: null, after_hours_message: null, max_waiting: null, max_wait_seconds: null, overflow_queue_id: null },
  }, "admin");
  check("intake line restored after the limit check", resetLine.ok, `${resetLine.status}`);
  await waitState("intake line limits cleared", (state) => {
    const q = (state.snapshot?.queues ?? []).find((l) => l.id === "q_intake");
    return q && q.max_waiting == null && q.business_hours == null && q.after_hours_message == null ? q : null;
  }, 10000, 100);

  // ===== Transfer appears on a live call and works once =====
  const phone = CALLERS[0];
  await gotoPage("agent1", "#work", WORK_TITLE);
  await setStatus("agent1", "agt_maya", "Available");
  await gotoPage("agent2", "#work", WORK_TITLE);
  await setStatus("agent2", "agt_luis", "Away");

  const cc = await dial(phone, "1");
  const offered = await waitState("offered to Maya with transfers on", (state) => {
    const call = (state.snapshot?.calls ?? []).find(
      (c) => c.caller_number === phone && c.queue_id === "q_intake" && c.state === "agent_ringing",
    );
    return call && call.offered_agent_id === "agt_maya" ? call : null;
  }, 15000, 100);
  check("call rings Maya with transfers on",
    offered.offered_agent_id === "agt_maya" && offered.agent_id === "agt_maya",
    { id: offered.id, state: offered.state, offered: offered.offered_agent_id });
  await waitUi("agent1", "answer button visible", () => Boolean(document.querySelector("section.callbar button.answer")), 12000);
  await clickRole("agent1", "section.callbar button.answer");
  const bridged = await waitState("Maya bridged with transfers on", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === offered.id);
    return call && call.state === "bridged" && call.agent_id === "agt_maya" && call.connected_at ? call : null;
  }, 20000, 120);
  const callId = bridged.id;
  await waitRelay("relay talk Maya with transfers on", callId, (stats) =>
    stats.hold === false && sameSet(stats.talk, ["agt_maya"]) &&
    (stats.browsers ?? []).some((b) => b.user === "agt_maya" && b.socket != null));

  await waitText("agent1", "connected with Transfer", /Connected/);
  const barInfo = await pages.agent1.page.evaluate(() => {
    const bar = document.querySelector("section.callbar");
    const buttons = Array.from(bar?.querySelectorAll("button") ?? []).map((b) => (b.textContent || "").trim());
    return { buttons, hasTransfer: buttons.some((t) => /^Transfer$/.test(t)) };
  });
  const transferBtn = pages.agent1.page.locator('section.callbar button', { hasText: /^Transfer$/ });
  const transferBtnVisible = await transferBtn.first().isVisible().catch(() => false);
  check("Transfer button appears on the live call when transfers are on",
    barInfo.hasTransfer && transferBtnVisible, barInfo);

  await gotoPage("agent2", "#work", WORK_TITLE);
  await setStatus("agent2", "agt_luis", "Available");
  await gotoPage("agent1", "#work", WORK_TITLE);
  await clickRole("agent1", 'section.callbar button:has-text("Transfer")');
  await pages.agent1.page.locator('input[aria-label="Find a person or line"]').waitFor({ state: "visible", timeout: 10000 });
  await shotBoth("agent1", "r-on-transfer", { wait: 220 });
  await pages.agent1.page.locator("label.pick", { hasText: "Luis Ortega" }).first().click();
  await clickRole("agent1", 'section.callbar button:has-text("Talk first")');

  const offering = await waitState("transfer offering to Luis", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === callId);
    return call && call.transfer && call.transfer.target?.id === "agt_luis" &&
      ["offering", "accepting"].includes(call.transfer.state) ? call : null;
  }, 15000, 100);
  check("transfer offer is out to Luis",
    offering.state === "transferring" && offering.transfer.target.kind === "agent" &&
    offering.transfer.from === "agt_maya",
    { state: offering.state, transfer: offering.transfer.state, target: offering.transfer.target });
  const offerStats = await waitRelay("relay hold during offer", callId, (stats) =>
    stats.hold === true && sameSet(stats.talk, []) && sameSet(stats.consult, []));
  check("caller is on hold and hears no one during the offer",
    offerStats.hold === true && sameSet(offerStats.talk, []) && sameSet(offerStats.consult, []), offerStats.hold);

  await waitUi("agent2", "offer screen", () => {
    const txt = document.body?.innerText || "";
    const answer = document.querySelector("section.callbar button.answer");
    return /Transfer from Maya/.test(txt) && /Inbound caller/.test(txt) && answer && /Answer/.test(answer.textContent || "");
  });
  await clickRole("agent2", "section.callbar button.answer");
  const consulting = await waitState("transfer consulting", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === callId);
    return call && call.transfer && call.transfer.state === "consulting" ? call : null;
  }, 20000, 100);
  const consultStats = await waitRelay("relay consult Maya and Luis", callId, (stats) =>
    sameSet(stats.consult, ["agt_maya", "agt_luis"]) && sameSet(stats.talk, []) && stats.hold === true &&
    (stats.browsers ?? []).filter((b) => b.socket != null).length >= 2);
  check("private talk: caller hears neither Maya nor Luis",
    consulting.state === "transferring" && consultStats.hold === true &&
    sameSet(consultStats.talk, []) && sameSet(consultStats.consult, ["agt_maya", "agt_luis"]),
    { consult: consultStats.consult, talk: consultStats.talk, hold: consultStats.hold });
  await waitText("agent1", "Maya private talk", /Private talk with Luis Ortega/i);

  await clickRole("agent1", 'section.callbar button:has-text("Send to Luis")');
  const handed = await waitState("handover done, Luis owns call", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === callId);
    if (!call || call.transfer || call.agent_id !== "agt_luis" || call.state !== "bridged") return null;
    const parts = call.parts ?? [];
    const mayaPart = parts.find((p) => p.agent_id === "agt_maya");
    const luisPart = parts.find((p) => p.agent_id === "agt_luis" && p.ended_at == null);
    if (!mayaPart || mayaPart.ended_at == null || mayaPart.end_reason !== "handed_off") return null;
    if (!luisPart || luisPart.role !== "owner") return null;
    return call;
  }, 20000, 100);
  const mayaPartGone = handed.parts.find((p) => p.agent_id === "agt_maya");
  check("Maya's part is handed off with Passed to Luis Ortega",
    mayaPartGone.outcome == null && mayaPartGone.preset === "Passed to Luis Ortega" &&
    mayaPartGone.end_reason === "handed_off",
    { outcome: mayaPartGone.outcome, preset: mayaPartGone.preset, reason: mayaPartGone.end_reason });
  const liveStats = await waitRelay("relay talk Luis only", callId, (stats) =>
    sameSet(stats.talk, ["agt_luis"]) && sameSet(stats.consult, []) && stats.hold === false);
  check("caller now hears Luis only",
    sameSet(liveStats.talk, ["agt_luis"]) && sameSet(liveStats.consult, []) && liveStats.hold === false,
    { talk: liveStats.talk, consult: liveStats.consult, hold: liveStats.hold });

  await waitText("agent1", "Maya wrap-up", /Finish wrap-up/i);
  const mayaWrap = await pageText("agent1");
  check("Maya sees wrap-up for her part with Passed to Luis",
    /Wrap-up/i.test(mayaWrap) && /Passed to Luis/.test(mayaWrap) && /Finish wrap-up/.test(mayaWrap),
    mayaWrap.slice(0, 360));
  await waitText("agent2", "Luis connected", /Connected/i);

  await pages.agent1.page.locator("form.notes label.pick", { hasText: "Transferred" }).first().click();
  await clickRole("agent1", "form.notes button.primary");
  const mayaSaved = await waitState("Maya transfer outcome saved", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === callId);
    const part = (call?.parts ?? []).find((p) => p.agent_id === "agt_maya");
    const agent = state.snapshot?.agents?.find((a) => a.id === "agt_maya");
    return part && part.outcome === "Transferred" && part.recorded_at && agent?.status === "Available" ? call : null;
  }, 15000, 120);
  check("Maya's Transferred outcome saves and Maya is free",
    mayaSaved.parts.find((p) => p.agent_id === "agt_maya").outcome === "Transferred",
    mayaSaved.parts.map((p) => ({ agent: p.agent_id, outcome: p.outcome })));
  await gotoPage("agent1", "#work", WORK_TITLE);
  await waitIdle("agent1", "idle after transfer wrap-up");

  await clickRole("agent2", "section.callbar button.hangup");
  const ended = await waitState("transfer call ended by Luis", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === callId);
    return call && call.state === "ended" && call.ended_at ? call : null;
  }, 15000, 100);
  const luisPartEnded = ended.parts.find((p) => p.agent_id === "agt_luis");
  check("Luis's part ended with the call",
    luisPartEnded.ended_at != null && luisPartEnded.outcome == null,
    { ended: luisPartEnded.ended_at, reason: luisPartEnded.end_reason });
  await waitText("agent2", "Luis wrap-up", /Finish wrap-up/i);
  await pages.agent2.page.locator("form.notes label.pick", { hasText: "Resolved" }).first().click();
  await clickRole("agent2", "form.notes button.primary");
  await waitState("Luis transfer outcome saved", (state) => {
    const live = (state.snapshot?.calls ?? []).some((c) => c.id === callId);
    const agent = state.snapshot?.agents?.find((a) => a.id === "agt_luis");
    return !live && agent?.status === "Available" ? state : null;
  }, 15000, 120);
  const finalCall = await until("finished transfer call saved", async () => {
    const fin = await finishedState();
    const row = (fin.calls ?? []).find((c) => c.id === callId);
    const maya = (row?.parts ?? []).find((p) => p.agent_id === "agt_maya");
    const luis = (row?.parts ?? []).find((p) => p.agent_id === "agt_luis");
    return row && row.disposition === "Resolved" && row.agent_id === "agt_luis" &&
      maya?.outcome === "Transferred" && luis?.outcome === "Resolved" ? row : null;
  }, 15000, 120);
  check("Transfer works once: caller handed to Luis with both outcomes saved",
    finalCall.disposition === "Resolved" && finalCall.agent_id === "agt_luis" &&
    finalCall.parts.find((p) => p.agent_id === "agt_maya")?.outcome === "Transferred",
    {
      disposition: finalCall.disposition, agent: finalCall.agent_id,
      parts: finalCall.parts.map((p) => ({ agent: p.agent_id, outcome: p.outcome, reason: p.end_reason, preset: p.preset })),
    });
  expectAudit.push({ action: "call.start" }, { action: "call.sendNow" });

  await until("transfer relay room ended", async () => {
    const stats = await safeRoomStats(callId);
    return stats && stats.ended === true;
  }, 10000, 120).catch(() => {});
  await gotoPage("agent2", "#work", WORK_TITLE);
  await waitIdle("agent2", "idle after transfer wrap-up");
  await setStatusSafe("agent1", "agt_maya", "Away");
  await setStatusSafe("agent2", "agt_luis", "Away");
  await gotoPage("agent1", "#work", WORK_TITLE);
  await waitIdle("agent1", "idle at switch-on end");
  await gotoPage("agent2", "#work", WORK_TITLE);
  await waitIdle("agent2", "idle at switch-on end");

  const post = await snapshot();
  const activeCalls = (post.calls ?? []).filter((c) => !["ended", "cancelled"].includes(c.state));
  check("switches-on checks leave no open calls and staff Away",
    activeCalls.length === 0 &&
    ["agt_maya", "agt_luis", "agt_priya"].every((id) => post.agents?.find((a) => a.id === id)?.status === "Away"),
    {
      active: activeCalls.map((c) => ({ id: c.id, state: c.state })),
      agents: (post.agents ?? []).map((a) => ({ id: a.id, status: a.status })),
    });

  await sleep(200);
}
