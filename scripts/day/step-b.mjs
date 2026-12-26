// Step b: talk-first handover between two agents, and both outcomes saved.
export async function run(day) {
  const {
    check, note, until, sleep, pages, inbound, waitGather, waitState,
    pressDigits, snapshot, finishedState, safeRoomStats, gotoPage, shotRole, setStatus,
    expectAudit, waitUi, clickRole, WORK_TITLE,
  } = day;

  const phone = day.CALLERS[6];
  const staffRow = (role, name) => pages[role].page.evaluate((who) => {
    const row = Array.from(document.querySelectorAll("table tr.staff"))
      .find((r) => (r.textContent || "").includes(who));
    return row ? (row.innerText || "").replace(/\s+/g, " ").trim() : null;
  }, name);
  async function waitStaff(role, name, pred, label, timeout = 15000) {
    return until(`${role} ${label}`, async () => {
      const row = await staffRow(role, name);
      return row && pred(row) ? row : null;
    }, timeout, 150);
  }
  const waitText = (role, label, pattern, timeout = 15000) =>
    waitUi(role, label, (src) => new RegExp(src, "i").test(document.body?.innerText || ""), timeout, pattern.source ?? String(pattern));
  async function waitRelay(label, callId, pred, timeout = 15000) {
    return until(label, async () => {
      const stats = await safeRoomStats(callId);
      return stats && pred(stats) ? stats : null;
    }, timeout, 80);
  }
  const sameSet = (list, want) => Array.isArray(list) && list.length === want.length && want.every((x) => list.includes(x));
  const waitIdle = (role, label, timeout = 10000) => until(`${role} ${label}`, () => pages[role].page.evaluate((wantTitle) => {
    const bar = document.querySelector("section.callbar");
    return document.title === wantTitle && bar && bar.classList.contains("idle") &&
      !bar.querySelector("button.answer");
  }, WORK_TITLE), timeout, 120);

  // ---- Own status: Maya Available, Luis Away, Priya Away.
  for (const [role, agentId, status] of [
    ["agent1", "agt_maya", "Available"],
    ["agent2", "agt_luis", "Away"],
    ["supervisor", "agt_priya", "Away"],
  ]) {
    await gotoPage(role, "#work", WORK_TITLE);
    await setStatus(role, agentId, status);
  }

  // Wait for both browser phones to be ready before making a call.
  for (const role of ["agent1", "agent2"]) {
    await until(`${role} phone ready`, async () => pages[role].page.evaluate(
      () => document.querySelector('button.sp-chip[data-status="ready"]') !== null,
    ), 15000, 150);
  }

  // ---- Inbound caller reaches Maya through the IVR menu.
  const fakeCall = inbound(phone);
  const cc = fakeCall.call_control_id;
  await waitGather(cc);
  pressDigits(cc, "1");
  const offered = await waitState("offered to Maya", (state) => {
    const call = (state.snapshot?.calls ?? []).find(
      (c) => c.caller_number === phone && c.queue_id === "q_intake" && c.state === "agent_ringing",
    );
    return call && call.offered_agent_id === "agt_maya" ? call : null;
  }, 15000, 100);
  check("call is ringing for Maya only", offered.offered_agent_id === "agt_maya" && offered.agent_id === "agt_maya",
    { id: offered.id, state: offered.state, offered: offered.offered_agent_id });
  await waitUi("agent1", "answer button visible", () => Boolean(document.querySelector("section.callbar button.answer")));

  // Four windows while the call rings: Maya sees the incoming call, Luis sees
  // no call, admin and supervisor see Maya Busy with the caller.
  await until("agent1 incoming text", async () => {
    const txt = await day.pageText("agent1");
    return /Incoming call/i.test(txt) && /Inbound caller/i.test(txt);
  }, 10000, 120);
  await waitIdle("agent2", "no call");
  for (const role of ["admin", "supervisor"]) {
    await gotoPage(role, "#operations", "Supervisor");
    const row = await waitStaff(role, "Maya Chen", (r) => /Busy/.test(r) && /Inbound caller/.test(r), "Maya ringing row");
    check(`${role} window shows Maya on the ringing call`, /Busy/.test(row) && /Inbound caller/.test(row), row);
    const luis = await waitStaff(role, "Luis Ortega", (r) => /Away/.test(r), "Luis Away row");
    check(`${role} window shows Luis Away`, /Away/.test(luis), luis);
  }

  // ---- Maya answers in the browser.
  await clickRole("agent1", "section.callbar button.answer");
  const bridged = await waitState("Maya bridged", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.caller_number === phone);
    return call && call.state === "bridged" && call.agent_id === "agt_maya" && call.connected_at ? call : null;
  }, 20000, 120);
  check("Maya owns the bridged call", bridged.agent_id === "agt_maya" && bridged.queue_id === "q_intake",
    { id: bridged.id, state: bridged.state, agent: bridged.agent_id });
  const callId = bridged.id;

  const joined = await waitRelay("relay talk Maya only", callId, (stats) =>
    sameSet(stats.talk, ["agt_maya"]) && stats.hold === false &&
    (stats.browsers ?? []).some((b) => b.user === "agt_maya" && b.socket != null),
  );
  check("caller hears Maya only", sameSet(joined.talk, ["agt_maya"]) && sameSet(joined.consult, []) &&
    joined.hold === false && joined.listen.length === 0 && joined.coach.length === 0,
  { talk: joined.talk, consult: joined.consult, listen: joined.listen, coach: joined.coach, hold: joined.hold });
  check("Luis is not in the caller's room", !(joined.browsers ?? []).some((b) => b.user === "agt_luis"),
    joined.browsers?.map((b) => b.user));

  // Four windows after answer.
  await until("agent1 connected text", async () => {
    const txt = await day.pageText("agent1");
    return /Connected/.test(txt) && /Inbound caller/.test(txt);
  }, 12000, 120);
  await waitIdle("agent2", "still no call");
  for (const role of ["admin", "supervisor"]) {
    const row = await waitStaff(role, "Maya Chen", (r) => /Busy/.test(r) && /Inbound caller/.test(r), "Maya bridged row");
    check(`${role} window shows Maya connected`, /Busy/.test(row) && /Inbound caller/.test(row), row);
  }

  // ---- Luis becomes Available after Maya has the caller.
  await gotoPage("agent2", "#work", WORK_TITLE);
  await setStatus("agent2", "agt_luis", "Available");

  // ---- Maya opens Transfer, picks Luis, presses Talk first.
  await gotoPage("agent1", "#work", WORK_TITLE);
  await clickRole("agent1", 'section.callbar button:has-text("Transfer")');
  await pages.agent1.page.locator('input[aria-label="Find a person or line"]').waitFor({ state: "visible", timeout: 10000 });
  await pages.agent1.page.locator("label.pick", { hasText: "Luis Ortega" }).first().click();
  await clickRole("agent1", 'section.callbar button:has-text("Talk first")');

  const offering = await waitState("transfer offering to Luis", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === callId);
    return call && call.transfer && call.transfer.target?.id === "agt_luis" &&
      ["offering", "accepting"].includes(call.transfer.state) ? call : null;
  }, 15000, 100);
  check("transfer offer is out to Luis", offering.state === "transferring" &&
    offering.transfer.target.kind === "agent" && offering.transfer.from === "agt_maya",
  { state: offering.state, transfer: offering.transfer.state, target: offering.transfer.target });

  const offerStats = await waitRelay("relay hold during offer", callId, (stats) =>
    stats.hold === true && sameSet(stats.talk, []) && sameSet(stats.consult, []),
  );
  check("caller is on hold and hears no one during the offer", offerStats.hold === true &&
    sameSet(offerStats.talk, []) && sameSet(offerStats.consult, []),
  { hold: offerStats.hold, talk: offerStats.talk, consult: offerStats.consult });

  // Four windows while the offer rings.
  await until("agent1 asking Luis", async () => /Asking Luis|Waiting for Luis/i.test(await day.pageText("agent1")), 12000, 120);
  await waitUi("agent2", "offer screen", () => {
    const txt = document.body?.innerText || "";
    const answer = document.querySelector("section.callbar button.answer");
    return /Transfer from Maya/.test(txt) && /Inbound caller/.test(txt) && answer && /Answer/.test(answer.textContent || "");
  });
  const offerText = await day.pageText("agent2");
  check("Luis sees the transfer offer with Answer and Decline",
    /Transfer from Maya/.test(offerText) && /Why Maya is sending/i.test(offerText) &&
    /Answer/.test(offerText) && /Decline/.test(offerText), offerText.slice(0, 300));
  for (const role of ["admin", "supervisor"]) {
    const maya = await waitStaff(role, "Maya Chen", (r) => /Busy/.test(r), "Maya busy row");
    const luis = await waitStaff(role, "Luis Ortega", (r) => /Busy/.test(r), "Luis busy row");
    check(`${role} window shows both staff busy on the offer`, /Busy/.test(maya) && /Busy/.test(luis), { maya, luis });
  }
  await shotRole("agent2", "b-offer-luis", { wait: 220 });
  await gotoPage("agent2", "#work", WORK_TITLE);

  // ---- Luis answers; his browser phone joins the consult room.
  await clickRole("agent2", "section.callbar button.answer");
  const consulting = await waitState("transfer consulting", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === callId);
    return call && call.transfer && call.transfer.state === "consulting" ? call : null;
  }, 20000, 100);
  check("Maya and Luis are in private talk", consulting.state === "transferring" &&
    consulting.transfer.state === "consulting",
  { state: consulting.state, transfer: consulting.transfer.state });

  const consultStats = await waitRelay("relay consult Maya and Luis", callId, (stats) =>
    sameSet(stats.consult, ["agt_maya", "agt_luis"]) && sameSet(stats.talk, []) && stats.hold === true &&
    (stats.browsers ?? []).filter((b) => b.socket != null).length >= 2,
  );
  check("private talk: caller hears neither Maya nor Luis", consultStats.hold === true &&
    sameSet(consultStats.talk, []) && sameSet(consultStats.consult, ["agt_maya", "agt_luis"]),
  { hold: consultStats.hold, talk: consultStats.talk, consult: consultStats.consult, browsers: consultStats.browsers });
  check("only Maya and Luis are in the private talk", consultStats.listen.length === 0 && consultStats.coach.length === 0,
    { listen: consultStats.listen, coach: consultStats.coach });

  // Four windows during private talk.
  await waitText("agent1", "Maya private talk", /Private talk with Luis Ortega/i);
  const mayaTalk = await day.pageText("agent1");
  check("Maya sees private talk with Send to Luis and the caller cannot hear",
    /The caller can.t hear you/i.test(mayaTalk) && /Send to Luis/.test(mayaTalk), mayaTalk.slice(0, 360));
  await waitText("agent2", "Luis private talk", /Private talk with Maya Chen/i);
  const luisTalk = await day.pageText("agent2");
  check("Luis sees private talk with Leave", /The caller can.t hear you/i.test(luisTalk) && /\bLeave\b/.test(luisTalk),
    luisTalk.slice(0, 360));
  for (const role of ["admin", "supervisor"]) {
    const maya = await waitStaff(role, "Maya Chen", (r) => /Busy/.test(r) && /Inbound caller/.test(r), "Maya private talk row");
    const luis = await waitStaff(role, "Luis Ortega", (r) => /Busy/.test(r), "Luis private talk row");
    check(`${role} window shows both staff busy during private talk`, /Busy/.test(maya) && /Busy/.test(luis), { maya, luis });
  }
  await shotRole("agent1", "b-private-talk-maya", { wait: 220 });

  // ---- Maya sends the caller to Luis.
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
  const mayaPart = handed.parts.find((p) => p.agent_id === "agt_maya");
  check("Maya's part is handed off with Passed to Luis Ortega",
    mayaPart.outcome == null && mayaPart.preset === "Passed to Luis Ortega" && mayaPart.end_reason === "handed_off",
    { outcome: mayaPart.outcome, preset: mayaPart.preset, reason: mayaPart.end_reason });
  note("handed off", { callId, parts: handed.parts.map((p) => ({ agent: p.agent_id, role: p.role, ended: p.ended_at, preset: p.preset, outcome: p.outcome })) });

  const liveStats = await waitRelay("relay talk Luis only", callId, (stats) =>
    sameSet(stats.talk, ["agt_luis"]) && sameSet(stats.consult, []) && stats.hold === false,
  );
  check("caller now hears Luis only", sameSet(liveStats.talk, ["agt_luis"]) && sameSet(liveStats.consult, []) &&
    liveStats.hold === false && liveStats.listen.length === 0 && liveStats.coach.length === 0 &&
    !(liveStats.browsers ?? []).some((b) => b.user === "agt_luis" && b.gate === true),
  { talk: liveStats.talk, consult: liveStats.consult, hold: liveStats.hold, browsers: liveStats.browsers });

  // Maya sees wrap-up for her handed-off part; Luis is live with the caller.
  await waitText("agent1", "Maya wrap-up", /Finish wrap-up/i);
  const mayaWrap = await day.pageText("agent1");
  check("Maya sees wrap-up for her part with Passed to Luis",
    /Wrap-up/i.test(mayaWrap) && /Passed to Luis/.test(mayaWrap) && /Finish wrap-up/.test(mayaWrap), mayaWrap.slice(0, 360));
  await waitText("agent2", "Luis connected", /Connected/i);
  const luisLive = await day.pageText("agent2");
  check("Luis's screen shows he is connected with the caller", /Connected/i.test(luisLive) && /Inbound caller/.test(luisLive),
    luisLive.slice(0, 300));
  await shotRole("agent1", "b-wrapup-maya", { wait: 220 });

  // ---- Maya saves her outcome.
  await pages.agent1.page.locator("form.notes label.pick", { hasText: "Transferred" }).first().click();
  await clickRole("agent1", "form.notes button.primary");
  const mayaSaved = await waitState("Maya outcome saved", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === callId);
    const part = (call?.parts ?? []).find((p) => p.agent_id === "agt_maya");
    const agent = state.snapshot?.agents?.find((a) => a.id === "agt_maya");
    return part && part.outcome === "Transferred" && part.recorded_at && agent?.status === "Available" ? call : null;
  }, 15000, 120);
  check("Maya outcome saved and Maya is free", mayaSaved.parts.find((p) => p.agent_id === "agt_maya").outcome === "Transferred",
    mayaSaved.parts.map((p) => ({ agent: p.agent_id, outcome: p.outcome })));

  // Four windows after Maya's outcome: Maya idle, Luis connected, staff rows.
  await gotoPage("agent1", "#work", WORK_TITLE);
  await waitIdle("agent1", "idle after wrap-up");
  check("Maya's window is back to no call", Boolean(await waitIdle("agent1", "still idle")));
  for (const role of ["admin", "supervisor"]) {
    await gotoPage(role, "#operations", "Supervisor");
    const maya = await waitStaff(role, "Maya Chen", (r) => /Available/.test(r), "Maya Available row");
    const luis = await waitStaff(role, "Luis Ortega", (r) => /Busy/.test(r) && /Inbound caller/.test(r), "Luis owner row");
    check(`${role} window shows Maya free and Luis on the call`, /Available/.test(maya) && /Busy/.test(luis) && /Inbound caller/.test(luis),
      { maya, luis });
  }

  // ---- Luis hangs up and saves his outcome.
  await clickRole("agent2", "section.callbar button.hangup");
  const ended = await waitState("call ended by Luis", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === callId);
    return call && call.state === "ended" && call.ended_at ? call : null;
  }, 15000, 100);
  const luisPartEnded = ended.parts.find((p) => p.agent_id === "agt_luis");
  check("Luis's part ended with the call", luisPartEnded.ended_at != null && luisPartEnded.outcome == null,
    { ended: luisPartEnded.ended_at, outcome: luisPartEnded.outcome, reason: luisPartEnded.end_reason });
  await waitText("agent2", "Luis wrap-up", /Finish wrap-up/i);
  check("Luis sees wrap-up after hanging up", /Wrap-up/i.test(await day.pageText("agent2")));

  await pages.agent2.page.locator("form.notes label.pick", { hasText: "Resolved" }).first().click();
  await clickRole("agent2", "form.notes button.primary");
  await waitState("Luis outcome saved", (state) => {
    const live = (state.snapshot?.calls ?? []).some((c) => c.id === callId);
    const agent = state.snapshot?.agents?.find((a) => a.id === "agt_luis");
    return !live && agent?.status === "Available" ? state : null;
  }, 15000, 120);
  const finalCall = await until("finished call saved", async () => {
    const finished = await finishedState();
    const call = (finished.calls ?? []).find((c) => c.id === callId);
    const part = (call?.parts ?? []).find((p) => p.agent_id === "agt_luis");
    return call && part?.outcome === "Resolved" && part.recorded_at &&
      call.disposition === "Resolved" ? call : null;
  }, 15000, 120);
  check("Luis outcome saved; final outcome is Resolved",
    finalCall.disposition === "Resolved" && finalCall.parts.find((p) => p.agent_id === "agt_luis").outcome === "Resolved",
    { disposition: finalCall.disposition, parts: finalCall.parts.map((p) => ({ agent: p.agent_id, outcome: p.outcome })) });

  // ---- All four windows show the finished call in History with Luis and Resolved.
  await until("relay room ended", async () => {
    const stats = await safeRoomStats(callId);
    return stats && stats.ended === true;
  }, 10000, 120).catch(() => {});
  for (const role of ["admin", "supervisor", "agent1", "agent2"]) {
    await gotoPage(role, "#history", "History");
    const row = await until(`${role} history row`, async () => {
      const text = await pages[role].page.evaluate((id) => {
        const rows = Array.from(document.querySelectorAll("details.record"));
        const hit = rows.find((r) => (r.textContent || "").includes(id));
        return hit ? (hit.textContent || "").replace(/\s+/g, " ").trim() : null;
      }, callId);
      return text && /Inbound caller/.test(text) && /Luis Ortega/.test(text) && /Resolved/.test(text) ? text : null;
    }, 15000, 200);
    check(`${role} window history shows Luis and Resolved`, /Inbound caller/.test(row) && /Luis Ortega/.test(row) && /Resolved/.test(row),
      row.slice(0, 300));
  }

  expectAudit.push(
    { action: "call.answer", userId: "person_maya" },
    { action: "call.start", userId: "person_maya" },
    { action: "call.answer", userId: "person_luis" },
    { action: "call.sendNow", userId: "person_maya" },
    { action: "call.saveOutcome", userId: "person_maya" },
    { action: "call.hangUp", userId: "person_luis" },
    { action: "call.saveOutcome", userId: "person_luis" },
  );
  await sleep(150);
}
