// Step c: transfer a caller to an outside number; private talk, send, wrap-up,
// and the outside leg ending finishes the call.
export async function run(day) {
  const {
    check, note, until, sleep, pages, inbound, waitGather, waitState,
    pressDigits, simulateAnswer, simulateHangup, snapshot, safeRoomStats,
    gotoPage, shotRole, setStatus, expectAudit, waitUi, waitIdle, clickRole, waitFake,
    finishedState, readCenterRecord,
    WORK_TITLE, OUTSIDE,
  } = day;

  const phone = "+12028675401";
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
    until(`${role} ${label}`, async () => {
      const txt = await day.pageText(role);
      return pattern.test(txt) ? txt : null;
    }, timeout, 120);
  async function waitRelay(label, callId, pred, timeout = 15000) {
    return until(label, async () => {
      const stats = await safeRoomStats(callId);
      return stats && pred(stats) ? stats : null;
    }, timeout, 80);
  }
  const sameSet = (list, want) => Array.isArray(list) && list.length === want.length && want.every((x) => list.includes(x));

  // ---- Own status: Luis Available, Maya Away, Priya Away.
  for (const [role, agentId, status] of [
    ["agent1", "agt_maya", "Away"],
    ["agent2", "agt_luis", "Available"],
    ["supervisor", "agt_priya", "Away"],
  ]) {
    await gotoPage(role, "#work", WORK_TITLE);
    await setStatus(role, agentId, status);
  }
  await until("agent2 phone ready", async () => pages.agent2.page.evaluate(
    () => document.querySelector('button.sp-chip[data-status="ready"]') !== null,
  ), 15000, 150);

  // ---- Inbound caller reaches Luis through the IVR menu.
  const fakeCall = inbound(phone);
  const cc = fakeCall.call_control_id;
  await waitGather(cc);
  pressDigits(cc, "1");
  const offered = await waitState("offered to Luis", (state) => {
    const call = (state.snapshot?.calls ?? []).find(
      (c) => c.caller_number === phone && c.queue_id === "q_intake" && c.state === "agent_ringing",
    );
    return call && call.offered_agent_id === "agt_luis" ? call : null;
  }, 15000, 100);
  check("call is ringing for Luis only", offered.offered_agent_id === "agt_luis" && offered.agent_id === "agt_luis",
    { id: offered.id, state: offered.state, offered: offered.offered_agent_id });
  await waitUi("agent2", "answer button visible", () => Boolean(document.querySelector("section.callbar button.answer")));
  await clickRole("agent2", "section.callbar button.answer");
  const bridged = await waitState("Luis bridged", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.caller_number === phone);
    return call && call.state === "bridged" && call.agent_id === "agt_luis" && call.connected_at ? call : null;
  }, 20000, 120);
  check("Luis owns the bridged call", bridged.agent_id === "agt_luis" && bridged.queue_id === "q_intake",
    { id: bridged.id, state: bridged.state, agent: bridged.agent_id });
  const callId = bridged.id;

  const joined = await waitRelay("relay talk Luis only", callId, (stats) =>
    sameSet(stats.talk, ["agt_luis"]) && stats.hold === false &&
    (stats.browsers ?? []).some((b) => b.user === "agt_luis" && b.socket != null),
  );
  check("caller hears Luis only before the transfer", sameSet(joined.talk, ["agt_luis"]) &&
    sameSet(joined.consult, []) && joined.hold === false && joined.listen.length === 0 && joined.coach.length === 0,
  { talk: joined.talk, consult: joined.consult, hold: joined.hold, listen: joined.listen, coach: joined.coach });

  // Four windows before the transfer: Luis connected, Maya away and no call,
  // admin and supervisor see Luis Busy with the caller and Maya Away.
  await waitText("agent2", "Luis connected", /Connected/i);
  await waitIdle("agent1", "Maya no call");
  check("Maya's window has no call while Luis is connected", Boolean(await waitIdle("agent1", "still no call")));
  for (const role of ["admin", "supervisor"]) {
    await gotoPage(role, "#operations", "Supervisor");
    const maya = await waitStaff(role, "Maya Chen", (r) => /Away/.test(r), "Maya Away row");
    const luis = await waitStaff(role, "Luis Ortega", (r) => /Busy/.test(r) && /Inbound caller/.test(r), "Luis bridged row");
    check(`${role} window shows Luis on the call and Maya Away`, /Away/.test(maya) && /Busy/.test(luis) && /Inbound caller/.test(luis),
      { maya, luis });
  }

  // ---- Luis opens Transfer, picks the outside number and starts private talk.
  await gotoPage("agent2", "#work", WORK_TITLE);
  await clickRole("agent2", 'section.callbar button:has-text("Transfer")');
  await pages.agent2.page.locator('input[aria-label="Find a person or line"]').waitFor({ state: "visible", timeout: 10000 });
  await pages.agent2.page.locator("label.pick", { hasText: "Call an outside number" }).first().click();
  const outsideInput = pages.agent2.page.locator('input[aria-label="Outside number"]');
  await outsideInput.waitFor({ state: "visible", timeout: 10000 });
  await outsideInput.fill(OUTSIDE);
  await clickRole("agent2", 'section.callbar button:has-text("Talk first")');

  const dialing = await waitState("outside dialing", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === callId);
    return call && call.transfer && call.transfer.target?.kind === "outside" &&
      call.transfer.target.id === OUTSIDE && call.transfer.state === "dialing" &&
      call.transfer.from === "agt_luis" ? call : null;
  }, 15000, 100);
  check("outside transfer is dialing with the caller held", dialing.state === "transferring" &&
    dialing.transfer.state === "dialing" && dialing.transfer.target.kind === "outside",
  { state: dialing.state, transfer: dialing.transfer.state, target: dialing.transfer.target });

  const outsideFake = await waitFake("outside dial command", (c) =>
    c.direction === "outgoing" && c.to === OUTSIDE && c.state !== "hangup", 15000);
  const outsideCc = outsideFake.call_control_id;
  check("the fake dialled the outside number with the @outside stream",
    /@outside|%40outside/.test(String(outsideFake.stream_url || "")),
    { to: outsideFake.to, direction: outsideFake.direction, stream_url: outsideFake.stream_url });

  const dialStats = await waitRelay("relay hold while outside dials", callId, (stats) =>
    stats.hold === true && sameSet(stats.talk, []) && sameSet(stats.consult, []),
  );
  check("caller hears no one while the outside number dials", dialStats.hold === true &&
    sameSet(dialStats.talk, []) && sameSet(dialStats.consult, []),
  { hold: dialStats.hold, talk: dialStats.talk, consult: dialStats.consult });

  // Four windows while the outside number dials.
  const dialText = await waitText("agent2", "Luis calling outside", new RegExp("Calling\\s+\\+1 \\(202\\) 867-5399", "i"));
  check("Luis sees the outside number being called",
    /Calling \+1 \(202\) 867-5399/i.test(dialText), dialText.slice(0, 320));
  await waitIdle("agent1", "Maya still no call");
  check("Maya's window is still idle while the outside number dials", true);
  for (const role of ["admin", "supervisor"]) {
    const luis = await waitStaff(role, "Luis Ortega", (r) => /Busy/.test(r) && /Inbound caller/.test(r), "Luis dialing row");
    const maya = await waitStaff(role, "Maya Chen", (r) => /Away/.test(r), "Maya Away row");
    check(`${role} window shows Luis busy with the caller during outside dialing`, /Busy/.test(luis) && /Inbound caller/.test(luis) && /Away/.test(maya),
      { luis, maya });
  }
  await shotRole("agent2", "c-outside-dialing", { wait: 220 });

  // ---- The outside number answers; relay hears sound and moves to private talk.
  simulateAnswer(outsideCc);
  const consulting = await waitState("outside private talk", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === callId);
    return call && call.transfer && call.transfer.state === "consulting" &&
      call.transfer.outside_answered && call.transfer.outside_sound_at &&
      call.state === "transferring" ? call : null;
  }, 20000, 100);
  check("Luis and the outside number are in private talk", consulting.state === "transferring" &&
    consulting.transfer.state === "consulting" && Boolean(consulting.transfer.outside_answered),
  { state: consulting.state, transfer: consulting.transfer.state, answered: consulting.transfer.outside_answered });

  const consultStats = await waitRelay("relay consult Luis and outside", callId, (stats) =>
    sameSet(stats.consult, ["agt_luis", "@outside"]) && sameSet(stats.talk, []) &&
    stats.hold === true && stats.outsideConnected === true && stats.outsideReady === true,
  );
  check("private talk: caller hears neither Luis nor the outside number", consultStats.hold === true &&
    sameSet(consultStats.talk, []) && sameSet(consultStats.consult, ["agt_luis", "@outside"]),
  { hold: consultStats.hold, talk: consultStats.talk, consult: consultStats.consult, outsideConnected: consultStats.outsideConnected, outsideReady: consultStats.outsideReady });
  check("no supervisor is listening or coaching", consultStats.listen.length === 0 && consultStats.coach.length === 0,
    { listen: consultStats.listen, coach: consultStats.coach });

  // Four windows during private talk.
  const talkText = await waitText("agent2", "Luis private talk with outside", /Private talk with \+1 \(202\) 867-5399/i);
  check("Luis sees private talk with the outside number and Send to outside",
    /The caller can.t hear you/i.test(talkText) && /Send to outside/.test(talkText), talkText.slice(0, 360));
  await waitIdle("agent1", "Maya no call in private talk");
  check("Maya's window has no call during private talk", true);
  for (const role of ["admin", "supervisor"]) {
    const luis = await waitStaff(role, "Luis Ortega", (r) => /Busy/.test(r) && /Inbound caller/.test(r), "Luis private talk row");
    const maya = await waitStaff(role, "Maya Chen", (r) => /Away/.test(r), "Maya Away row");
    check(`${role} window shows Luis busy with the caller during private talk`, /Busy/.test(luis) && /Inbound caller/.test(luis) && /Away/.test(maya),
      { luis, maya });
  }
  await shotRole("agent2", "c-outside-private-talk", { wait: 220 });

  // ---- Luis sends the caller to the outside number.
  await clickRole("agent2", 'section.callbar button:has-text("Send to outside")');
  const handed = await waitState("sent to outside", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === callId);
    if (!call || call.transfer?.state !== "outside_live" || call.state !== "transferred" ||
      call.agent_id != null || !call.transfer.handed_off_at) return null;
    const part = (call.parts ?? []).find((p) => p.agent_id === "agt_luis");
    if (!part || part.ended_at == null || part.end_reason !== "outside" ||
      part.preset !== "Passed to outside" || part.outcome != null) return null;
    return call;
  }, 20000, 100);
  const luisPart = handed.parts.find((p) => p.agent_id === "agt_luis");
  check("Luis's part is handed to the outside number with Passed to outside",
    luisPart.end_reason === "outside" && luisPart.preset === "Passed to outside" && luisPart.outcome == null,
    { reason: luisPart.end_reason, preset: luisPart.preset, outcome: luisPart.outcome, disposition: handed.disposition });
  note("outside handed off", {
    callId, state: handed.state, agent_id: handed.agent_id,
    transfer: handed.transfer?.state, handed_off_at: handed.transfer?.handed_off_at,
    parts: handed.parts.map((p) => ({ agent: p.agent_id, ended: Boolean(p.ended_at), preset: p.preset, outcome: p.outcome })),
  });

  const liveStats = await waitRelay("relay talk outside only", callId, (stats) =>
    sameSet(stats.talk, ["@outside"]) && sameSet(stats.consult, []) && stats.hold === false,
  );
  check("caller now hears the outside number only", sameSet(liveStats.talk, ["@outside"]) &&
    sameSet(liveStats.consult, []) && liveStats.hold === false &&
    liveStats.listen.length === 0 && liveStats.coach.length === 0,
  { talk: liveStats.talk, consult: liveStats.consult, hold: liveStats.hold, listen: liveStats.listen, coach: liveStats.coach });

  // Luis sees wrap-up for his part; the caller stays on the transferred call.
  const wrapText = await waitText("agent2", "Luis wrap-up", /Finish wrap-up/i);
  check("Luis sees wrap-up for his part with Passed to outside",
    /Wrap-up/i.test(wrapText) && /Passed to outside/.test(wrapText) && /Finish wrap-up/.test(wrapText),
    wrapText.slice(0, 360));
  await shotRole("agent2", "c-outside-wrapup", { wait: 220 });

  // ---- Luis saves his outcome; the transferred call stays up with the outside number.
  await pages.agent2.page.locator("form.notes label.pick", { hasText: "Transferred" }).first().click();
  await clickRole("agent2", "form.notes button.primary");
  // The finished staff part leaves the live snapshot; the outside leg stays
  // up in the stored call until the outside party hangs up.
  const luisSaved = await until("Luis outcome saved", async () => {
    const call = readCenterRecord("call:" + callId);
    const part = (call?.parts ?? []).find((p) => p.agent_id === "agt_luis");
    const snap = await snapshot();
    const agent = snap.agents?.find((a) => a.id === "agt_luis");
    return part && part.outcome === "Transferred" && part.recorded_at &&
      call.disposition === "Transferred" && call.state === "transferred" &&
      agent?.status === "Available" ? call : null;
  }, 15000, 120);
  check("Luis outcome saved; final result is Transferred and Luis is free",
    luisSaved.disposition === "Transferred" && luisSaved.state === "transferred" && luisSaved.agent_id == null,
    { disposition: luisSaved.disposition, state: luisSaved.state, agent_id: luisSaved.agent_id });

  // Four windows after Luis frees up: Luis idle/Available, Maya away, staff rows.
  await gotoPage("agent2", "#work", WORK_TITLE);
  await waitIdle("agent2", "Luis idle after wrap-up");
  check("Luis's window is back to no call", true);
  await waitIdle("agent1", "Maya no call after Luis wrap-up");
  check("Maya's window still has no call", true);
  for (const role of ["admin", "supervisor"]) {
    const luis = await waitStaff(role, "Luis Ortega", (r) => /Available/.test(r), "Luis Available row");
    const maya = await waitStaff(role, "Maya Chen", (r) => /Away/.test(r), "Maya Away row");
    check(`${role} window shows Luis free and Maya Away`, /Available/.test(luis) && /Away/.test(maya), { luis, maya });
  }

  // ---- The outside party hangs up; the caller leg is hung up and the call ends.
  simulateHangup(outsideCc, "normal_clearing");
  const ended = await until("transferred call ended", async () => {
    const finished = await finishedState();
    const call = (finished.calls ?? []).find((c) => c.id === callId);
    return call && call.state === "ended" && call.ended_at && call.disposition === "Transferred" ? call : null;
  }, 15000, 120);
  check("outside hangup ends the call and keeps the Transferred result",
    ended.state === "ended" && !ended.transfer && ended.disposition === "Transferred",
    { state: ended.state, disposition: ended.disposition, transfer: ended.transfer });
  await until("both fake legs hung up", async () => {
    const caller = fakeCall;
    const outside = outsideFake;
    return (caller.state === "hangup" || caller.ended_at) && (outside.state === "hangup" || outside.ended_at);
  }, 12000, 100);
  check("both the caller leg and outside leg are closed in the fake", true);

  // ---- History shows the outside call to the people who worked it and
  // supervisors; Maya was never on it, so her scoped History stays empty.
  for (const role of ["admin", "supervisor", "agent2"]) {
    await gotoPage(role, "#history", "History");
    const row = await until(`${role} history row`, async () => {
      const text = await pages[role].page.evaluate((id) => {
        const rows = Array.from(document.querySelectorAll("details.record"));
        const hit = rows.find((r) => (r.textContent || "").includes(id));
        return hit ? (hit.textContent || "").replace(/\s+/g, " ").trim() : null;
      }, callId);
      return text && /Inbound caller/.test(text) && /Unassigned/.test(text) && /Transferred/.test(text) ? text : null;
    }, 15000, 200);
    check(`${role} window history shows the outside transfer as Transferred and Unassigned`,
      /Inbound caller/.test(row) && /Unassigned/.test(row) && /Transferred/.test(row), row.slice(0, 320));
  }
  await gotoPage("agent1", "#history", "History");
  const mayaSees = await until("agent1 history loaded", async () => {
    const out = await pages.agent1.page.evaluate((id) => {
      const text = document.body.innerText || "";
      if (!/All calls/.test(text) || /Loading calls/.test(text)) return null;
      return Array.from(document.querySelectorAll("details.record")).some((r) => (r.textContent || "").includes(id));
    }, callId);
    return out === null ? null : { sees: out };
  }, 15000, 200);
  check("Maya's History does not show Luis's outside call", mayaSees.sees === false, mayaSees);

  expectAudit.push(
    { action: "call.answer", userId: "person_luis" },
    { action: "call.start", userId: "person_luis" },
    { action: "call.sendNow", userId: "person_luis" },
    { action: "call.saveOutcome", userId: "person_luis" },
  );
  await sleep(150);
}
