// Step d: a call back, no answer, the second try, and wrap-up.
export async function run(day) {
  const {
    check, note, until, sleep, pages, waitState, snapshot, safeRoomStats,
    gotoPage, shotRole, setStatus, expectAudit, waitUi, waitIdle, clickRole, waitFake,
    simulateAnswer, apiPost, updateCenterRecord, stopNext, startNext, reloadAll,
    startPhone, finishedState, readCenterRecord, WORK_TITLE,
  } = day;

  const PHONE = "+12028675402";
  const NAME = "Sam Retry";
  const REASON = "Call about intake";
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
  const findCallback = (state) => (state.snapshot?.callbacks ?? []).find((c) => c.phone === PHONE) ?? null;
  async function ensurePhone(role) {
    const { page } = pages[role];
    const ready = () => page.evaluate(
      () => document.querySelector('button.sp-chip[data-status="ready"]') !== null,
    );
    await until(`${role} phone chip`, async () => page.evaluate(
      () => Boolean(document.querySelector("button.sp-chip")),
    ), 15000, 100);
    const status = await page.evaluate(
      () => document.querySelector("button.sp-chip")?.getAttribute("data-status") || "",
    );
    if (status === "ready") return;
    if (["idle", "mic-blocked", "no-mic"].includes(status)) {
      await startPhone(role);
      return;
    }
    await until(`${role} phone auto-start ready`, ready, 25000, 150);
  }

  // ---- Own status: Maya and Luis Away so no call back is offered yet.
  for (const [role, agentId, status] of [
    ["agent1", "agt_maya", "Away"],
    ["agent2", "agt_luis", "Away"],
    ["supervisor", "agt_priya", "Away"],
  ]) {
    await gotoPage(role, "#work", WORK_TITLE);
    await setStatus(role, agentId, status);
  }

  // ---- A call back is added for the intake line while everyone is Away.
  // Admin has no staff link, so the supervisor adds it.
  const created = await apiPost("/api/callbacks", {
    action: "create", phone: PHONE, name: NAME, reason: REASON, lineId: "q_intake",
  }, "supervisor");
  check("call back created", created.ok && Boolean(created.data?.snapshot?.callbacks?.some((c) => c.phone === PHONE)),
    `${created.status} ${JSON.stringify(created.data).slice(0, 240)}`);
  const cb = await waitState("call back pending", (state) => {
    const cb = findCallback(state);
    return cb && cb.status === "pending" && cb.offered_agent_id == null ? cb : null;
  }, 12000, 100);
  const callbackId = cb.id;
  note("callback created", { id: callbackId, phone: cb.phone, name: cb.name, line: cb.queue_id ?? cb.line_id ?? null });

  // ---- Maya becomes Available; the call back is offered to her.
  await gotoPage("agent1", "#work", WORK_TITLE);
  await setStatus("agent1", "agt_maya", "Available");
  const offered = await waitState("call back offered to Maya", (state) => {
    const c = findCallback(state);
    return c && c.status === "pending" && c.offered_agent_id === "agt_maya" && c.offer_expires_at ? c : null;
  }, 15000, 100);
  check("call back is offered to Maya only", offered.offered_agent_id === "agt_maya" && offered.status === "pending",
    { id: offered.id, status: offered.status, offered: offered.offered_agent_id, expires: offered.offer_expires_at });

  await waitUi("agent1", "call back offer card", () => {
    const txt = document.body?.innerText || "";
    const card = document.querySelector("section.callbar button.answer");
    return /Callback offer/i.test(txt) && /Sam Retry/.test(txt) && Boolean(card);
  }, 12000);
  const offerText = await day.pageText("agent1");
  check("Maya sees the call back offer with Call and Decline",
    /Callback offer/i.test(offerText) && /Sam Retry/.test(offerText) &&
    /Not dialed yet\. Press Call to ring Sam\./i.test(offerText) &&
    /\+1 \(202\) 867-5402/.test(offerText) && /Decline/.test(offerText),
    offerText.slice(0, 420));
  check("Maya's Call button says Call",
    (await pages.agent1.page.locator("section.callbar button.answer").first().textContent() || "").trim() === "Call");
  await waitIdle("agent2", "no call back offer for Luis");
  check("Luis's window has no call back offer", !/Callback offer/i.test(await day.pageText("agent2")));
  for (const role of ["admin", "supervisor"]) {
    await gotoPage(role, "#work", WORK_TITLE);
    await waitUi(role, "call back row on work page", () => {
      const worklist = document.querySelector(".worklist");
      const box = Array.from(document.querySelectorAll("section.section", worklist || document))
        .find((s) => (s.querySelector("h2")?.textContent || "").trim() === "Callbacks");
      return Boolean(box && /Sam Retry/.test(box.textContent || "") && !/Calling/.test(box.textContent || ""));
    }, 12000);
    check(`${role} window shows the waiting call back`, true);
  }
  await shotRole("agent1", "d-offer", { wait: 220 });

  // ---- Maya presses Call: the customer number is dialled but not answered.
  await clickRole("agent1", "section.callbar button.answer");
  const calling = await waitState("callback calling", (state) => {
    const c = findCallback(state);
    const agent = state.snapshot?.agents?.find((a) => a.id === "agt_maya");
    return c && c.status === "calling" && c.attempts === 1 && c.call_id && c.agent_id === "agt_maya" && agent?.status === "Busy"
      ? { c, call: (state.snapshot?.calls ?? []).find((x) => x.id === c.call_id) ?? null } : null;
  }, 15000, 100);
  const firstCallId = calling.c.call_id;
  check("first try is calling once and Maya is Busy",
    calling.c.attempts === 1 && calling.c.agent_id === "agt_maya" && Boolean(firstCallId),
    { status: calling.c.status, attempts: calling.c.attempts, call: firstCallId });
  const firstFake = await waitFake("first callback dial to Sam", (c) =>
    c.direction === "outgoing" && c.to === PHONE && c.state !== "hangup", 15000);
  const firstCc = firstFake.call_control_id;
  check("the fake dialled Sam's number only", firstFake.to === PHONE && firstFake.direction === "outgoing",
    { to: firstFake.to, from: firstFake.from, direction: firstFake.direction });
  await waitText("agent1", "Maya sees the call back ringing out", /Sam Retry/i);
  await waitIdle("agent2", "Luis still idle");
  check("Luis's window is still idle while the call back dials", true);
  for (const role of ["admin", "supervisor"]) {
    await gotoPage(role, "#operations", "Supervisor");
    const maya = await waitStaff(role, "Maya Chen", (r) => /Busy/.test(r) && /Sam Retry/.test(r), "Maya busy on call back");
    check(`${role} window shows Maya Busy on the call back`, /Busy/.test(maya) && /Sam Retry/.test(maya), maya);
  }

  // ---- Nobody answers: after 25 seconds the try fails and is scheduled for later.
  const missed = await waitState("callback no answer", (state) => {
    const c = findCallback(state);
    return c && c.status === "pending" && c.last_error === "no_answer" && c.attempts === 1 &&
      c.next_try_at && c.offered_agent_id == null ? c : null;
  }, 40000, 200);
  const nextTry = Date.parse(missed.next_try_at);
  check("no answer keeps one try and schedules the next one about five minutes later",
    Number.isFinite(nextTry) && nextTry > Date.now() + 240000 && nextTry < Date.now() + 360000,
    { attempts: missed.attempts, last_error: missed.last_error, next_try_at: missed.next_try_at });
  await until("first callback call ended in the fake", async () => {
    const c = [...day.fake.calls.values()].find((x) => x.call_control_id === firstCc);
    return !c || c.state === "hangup" || Boolean(c.ended_at);
  }, 12000, 100);
  const afterMiss = await waitState("Maya free after no answer", (state) => {
    const agent = state.snapshot?.agents?.find((a) => a.id === "agt_maya");
    const call = (state.snapshot?.calls ?? []).find((x) => x.id === firstCallId);
    return agent?.status === "Available" && (!call || call.state === "ended") ? { agent, call } : null;
  }, 10000, 100);
  check("Maya is free again after the missed call back", afterMiss.agent.status === "Available",
    { status: afterMiss.agent.status, call: afterMiss.call?.state ?? "removed" });

  // Four windows after the missed try: both agents see it is due again later,
  // admin and supervisor see Maya free.
  await gotoPage("agent1", "#work", WORK_TITLE);
  await waitUi("agent1", "call back not due yet", () => {
    const worklist = document.querySelector(".worklist");
    const box = Array.from(document.querySelectorAll("section.section", worklist || document))
      .find((s) => (s.querySelector("h2")?.textContent || "").trim() === "Callbacks");
    const text = box?.textContent || "";
    return Boolean(box && /Caller/.test(text) && /Number shows once you call back/i.test(text) &&
      /Try again at/i.test(text) && !/\[redacted\]/.test(text));
  }, 12000);
  const agent1Text = await day.pageText("agent1");
  check("Maya's call back list shows Caller, the call back hint and due later",
    /Try again at/i.test(agent1Text) && /Number shows once you call back/i.test(agent1Text) &&
    /Call about intake/i.test(agent1Text) && !/\[redacted\]/.test(agent1Text) && !/Sam Retry/.test(agent1Text),
    agent1Text.slice(0, 360));
  await gotoPage("agent2", "#work", WORK_TITLE);
  await waitUi("agent2", "call back not due yet", () => {
    const worklist = document.querySelector(".worklist");
    const box = Array.from(document.querySelectorAll("section.section", worklist || document))
      .find((s) => (s.querySelector("h2")?.textContent || "").trim() === "Callbacks");
    const text = box?.textContent || "";
    return Boolean(box && /Caller/.test(text) && /Number shows once you call back/i.test(text) &&
      /Try again at/i.test(text) && !/\[redacted\]/.test(text));
  }, 12000);
  await waitIdle("agent2", "Luis idle with call back due later");
  const agent2Text = await day.pageText("agent2");
  check("Luis's window shows Caller, the call back hint and due later without a call",
    /Try again at/i.test(agent2Text) && /Number shows once you call back/i.test(agent2Text) &&
    /Call about intake/i.test(agent2Text) && !/\[redacted\]/.test(agent2Text) && !/Sam Retry/.test(agent2Text),
    agent2Text.slice(0, 360));
  for (const role of ["admin", "supervisor"]) {
    await gotoPage(role, "#operations", "Supervisor");
    const maya = await waitStaff(role, "Maya Chen", (r) => /Available/.test(r), "Maya available row");
    check(`${role} window shows Maya free after no answer`, /Available/.test(maya), maya);
  }
  await gotoPage("agent1", "#work", WORK_TITLE);
  await waitUi("agent1", "call back not due yet", () => {
    const worklist = document.querySelector(".worklist");
    const box = Array.from(document.querySelectorAll("section.section", worklist || document))
      .find((s) => (s.querySelector("h2")?.textContent || "").trim() === "Callbacks");
    const text = box?.textContent || "";
    return Boolean(box && /Caller/.test(text) && /Number shows once you call back/i.test(text) &&
      /Try again at/i.test(text) && !/\[redacted\]/.test(text));
  }, 12000);
  await shotRole("agent1", "d-no-answer", { wait: 220 });

  // ---- Restart the app with the next try time brought forward.
  for (const role of Object.keys(pages)) await pages[role].page.goto("about:blank").catch(() => {});
  const stopped = await stopNext();
  check("app stopped for the retry edit", stopped.ok, stopped);
  updateCenterRecord(`callback:${callbackId}`, (record) => ({
    ...record,
    next_try_at: new Date(Date.now() + 1000).toISOString(),
  }));
  const started = await startNext();
  check("app restarted with the call back due", started.ok, started);
  await reloadAll();
  for (const role of ["supervisor", "agent1", "agent2"]) await ensurePhone(role);
  await gotoPage("agent1", "#work", WORK_TITLE);

  const offeredAgain = await waitState("call back offered again", (state) => {
    const c = findCallback(state);
    return c && c.status === "pending" && c.offered_agent_id === "agt_maya" && c.attempts === 1 &&
      c.offer_expires_at && Date.parse(c.offer_expires_at) > Date.now() ? c : null;
  }, 30000, 100);
  check("the second try offers the call back to Maya again",
    offeredAgain.offered_agent_id === "agt_maya" && offeredAgain.attempts === 1,
    { status: offeredAgain.status, offered: offeredAgain.offered_agent_id, attempts: offeredAgain.attempts });
  await waitUi("agent1", "second call back offer card", () => {
    const card = document.querySelector("section.callbar button.answer");
    return Boolean(card) && /Callback offer/i.test(document.body?.innerText || "") && /Sam Retry/.test(document.body?.innerText || "");
  }, 12000);
  await clickRole("agent1", "section.callbar button.answer");

  const callingAgain = await waitState("second try calling", (state) => {
    const c = findCallback(state);
    return c && c.status === "calling" && c.attempts === 2 && c.call_id && c.agent_id === "agt_maya" ? c : null;
  }, 15000, 100);
  const secondCallId = callingAgain.call_id;
  check("second try is attempt two for Maya", callingAgain.attempts === 2 && secondCallId !== firstCallId,
    { attempts: callingAgain.attempts, call: secondCallId, first: firstCallId });
  const secondFake = await waitFake("second callback dial to Sam", (c) =>
    c.direction === "outgoing" && c.to === PHONE && c.call_control_id !== firstCc && c.state !== "hangup", 15000);
  const secondCc = secondFake.call_control_id;
  simulateAnswer(secondCc);

  const connected = await waitState("second try bridged", (state) => {
    const call = (state.snapshot?.calls ?? []).find((x) => x.id === secondCallId);
    return call && call.state === "bridged" && call.connected_at && call.agent_id === "agt_maya" && call.caller_label === NAME ? call : null;
  }, 20000, 100);
  check("Sam answers and is connected to Maya", connected.state === "bridged" && connected.agent_id === "agt_maya",
    { id: connected.id, state: connected.state, agent: connected.agent_id, label: connected.caller_label });
  const talk = await waitRelay("relay talk Maya on the call back", secondCallId, (stats) =>
    sameSet(stats.talk, ["agt_maya"]) && stats.hold === false &&
    (stats.browsers ?? []).some((b) => b.user === "agt_maya" && b.socket != null),
  );
  check("caller hears Maya only on the call back", sameSet(talk.talk, ["agt_maya"]) && sameSet(talk.consult, []) &&
    talk.listen.length === 0 && talk.coach.length === 0,
  { talk: talk.talk, consult: talk.consult, listen: talk.listen, coach: talk.coach, hold: talk.hold });

  // Four windows while the second try is connected.
  await waitText("agent1", "Maya connected to Sam", /Connected/i);
  const liveText = await day.pageText("agent1");
  check("Maya's window shows Sam Retry connected", /Sam Retry/.test(liveText) && /Connected/.test(liveText), liveText.slice(0, 320));
  await waitIdle("agent2", "Luis idle during retry");
  check("Luis's window has no call during the retry", true);
  for (const role of ["admin", "supervisor"]) {
    await gotoPage(role, "#operations", "Supervisor");
    const maya = await waitStaff(role, "Maya Chen", (r) => /Busy/.test(r) && /Sam Retry/.test(r), "Maya busy on retry");
    check(`${role} window shows Maya Busy on the retry`, /Busy/.test(maya) && /Sam Retry/.test(maya), maya);
  }
  await gotoPage("agent1", "#work", WORK_TITLE);
  await waitText("agent1", "Maya connected to Sam", /Connected/i);
  await shotRole("agent1", "d-retry-connected", { wait: 220 });

  // ---- Maya hangs up and saves the outcome.
  await clickRole("agent1", "section.callbar button.hangup");
  const ended = await waitState("call back call ended", (state) => {
    const call = (state.snapshot?.calls ?? []).find((x) => x.id === secondCallId);
    return call && call.state === "ended" && call.ended_at ? call : null;
  }, 15000, 100);
  check("the second call back ended after Maya hung up", ended.state === "ended" && ended.agent_id === "agt_maya",
    { id: ended.id, state: ended.state, ended_at: ended.ended_at });
  await waitUi("agent1", "wrap-up shows for Maya", () => /Finish wrap-up/i.test(document.body?.innerText || ""));
  await pages.agent1.page.locator("form.notes label.pick", { hasText: "Resolved" }).first().click();
  await clickRole("agent1", "form.notes button.primary");
  const done = await until("call back completed", async () => {
    const c = readCenterRecord("callback:" + callbackId);
    const state = await snapshot();
    const agent = state.agents?.find((a) => a.id === "agt_maya");
    if (!c || c.status !== "completed" || c.disposition !== "Resolved" || c.attempts !== 2 || agent?.status !== "Available") return null;
    const finished = await finishedState();
    const call = (finished.calls ?? []).find((x) => x.id === secondCallId);
    return call?.disposition === "Resolved" ? { c, call } : null;
  }, 15000, 120);
  check("call back is completed with Resolved after two tries",
    done.c.status === "completed" && done.c.disposition === "Resolved" && done.c.attempts === 2,
    { status: done.c.status, disposition: done.c.disposition, attempts: done.c.attempts, ended_at: done.c.ended_at });
  check("Maya is free after saving the outcome", done.call.disposition === "Resolved");

  // History shows the finished call back to the people who worked it and
  // supervisors; Luis was never on it, so his scoped History stays empty.
  for (const role of ["admin", "supervisor", "agent1"]) {
    await gotoPage(role, "#history", "History");
    const row = await until(`${role} history row for call back`, async () => {
      const text = await pages[role].page.evaluate((id) => {
        const rows = Array.from(document.querySelectorAll("details.record"));
        const hit = rows.find((r) => (r.textContent || "").includes(id));
        return hit ? (hit.textContent || "").replace(/\s+/g, " ").trim() : null;
      }, secondCallId);
      return text && /Sam Retry/.test(text) && /Maya Chen/.test(text) && /Resolved/.test(text) ? text : null;
    }, 15000, 200);
    check(`${role} window history shows Sam Retry, Maya and Resolved`,
      /Sam Retry/.test(row) && /Maya Chen/.test(row) && /Resolved/.test(row), row.slice(0, 320));
  }
  await gotoPage("agent2", "#history", "History");
  const luisSees = await until("agent2 history loaded", async () => {
    const out = await pages.agent2.page.evaluate((id) => {
      const text = document.body.innerText || "";
      if (!/All calls/.test(text) || /Loading calls/.test(text)) return null;
      return Array.from(document.querySelectorAll("details.record")).some((r) => (r.textContent || "").includes(id));
    }, secondCallId);
    return out === null ? null : { sees: out };
  }, 15000, 200);
  check("Luis's History does not show Maya's call back", luisSees.sees === false, luisSees);

  expectAudit.push(
    { action: "callback.create", userId: "person_priya" },
    { action: "callback.claim", userId: "person_maya" },
    { action: "call.hangup", userId: "person_maya" },
    { action: "call.dispose", userId: "person_maya" },
  );
  await sleep(150);
}
