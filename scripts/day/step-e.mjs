// Step e: a supervisor listens and then coaches on a live browser call; the
// caller hears none of it.
export async function run(day) {
  const {
    check, note, until, sleep, pages, inbound, waitGather, waitState,
    pressDigits, safeRoomStats, gotoPage, shotRole, setStatus, expectAudit,
    waitUi, waitIdle, clickRole, finishedState, WORK_TITLE,
  } = day;

  const phone = "+12028675403";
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
  const sameSet = (list, want) =>
    Array.isArray(list) && list.length === want.length && want.every((x) => list.includes(x));

  // Who hears whom in the relay room, from its signed stats and the mix rules:
  // caller hears talk only; talk staff hear caller, talk peers and coaches
  // aimed at them; listeners/coaches hear caller, talk, consult and coaches.
  function audible(stats, listener) {
    const talk = stats.talk ?? [];
    const consult = stats.consult ?? [];
    const listen = stats.listen ?? [];
    const coach = stats.coach ?? [];
    const gated = new Set((stats.browsers ?? []).filter((b) => b.gate).map((b) => b.user));
    const open = (id) => (id === "@outside" ? Boolean(stats.outsideConnected) : !gated.has(id));
    const out = new Set();
    if (listener === "@caller") {
      if (!stats.hold) for (const id of talk) if (id !== "@caller" && open(id)) out.add(id);
      return [...out].sort();
    }
    if (talk.includes(listener)) {
      if (!stats.hold && stats.telnyxReady) out.add("@caller");
      for (const id of talk) {
        if (id === listener || id === "@caller") continue;
        if (open(id)) out.add(id);
      }
      for (const c of coach) {
        if (c.to?.includes(listener) && c.by !== listener && open(c.by)) out.add(c.by);
      }
      return [...out].sort();
    }
    if (consult.includes(listener)) {
      for (const id of consult) {
        if (id === listener || id === "@caller") continue;
        if (open(id)) out.add(id);
      }
      for (const c of coach) {
        if (c.to?.includes(listener) && c.by !== listener && open(c.by)) out.add(c.by);
      }
      return [...out].sort();
    }
    if (listen.includes(listener) || coach.some((c) => c.by === listener)) {
      if (stats.telnyxReady) out.add("@caller");
      for (const id of [...talk, ...consult]) {
        if (id === listener || id === "@caller") continue;
        if (open(id)) out.add(id);
      }
      for (const c of coach) {
        if (c.by !== listener && open(c.by)) out.add(c.by);
      }
      return [...out].sort();
    }
    return [];
  }
  const sayAudible = (stats) => ({
    caller: audible(stats, "@caller"),
    maya: audible(stats, "agt_maya"),
    priya: audible(stats, "agt_priya"),
    luis: audible(stats, "agt_luis"),
  });

  // ---- Own status: Maya Available, Luis Away, Priya Away.
  for (const [role, agentId, status] of [
    ["agent1", "agt_maya", "Available"],
    ["agent2", "agt_luis", "Away"],
    ["supervisor", "agt_priya", "Away"],
  ]) {
    await gotoPage(role, "#work", WORK_TITLE);
    await setStatus(role, agentId, status);
  }
  await until("agent1 phone ready", async () => pages.agent1.page.evaluate(
    () => document.querySelector('button.sp-chip[data-status="ready"]') !== null,
  ), 15000, 150);

  // ---- Inbound caller reaches Maya and is answered in the browser.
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
  await clickRole("agent1", "section.callbar button.answer");
  const bridged = await waitState("Maya bridged", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.caller_number === phone);
    return call && call.state === "bridged" && call.agent_id === "agt_maya" && call.connected_at ? call : null;
  }, 20000, 120);
  const callId = bridged.id;
  check("Maya owns the bridged browser call", bridged.agent_id === "agt_maya" && bridged.staff_audio === "browser",
    { id: callId, state: bridged.state, agent: bridged.agent_id, staff_audio: bridged.staff_audio });

  const base = await waitRelay("relay talk Maya only", callId, (stats) =>
    sameSet(stats.talk, ["agt_maya"]) && stats.hold === false &&
    (stats.browsers ?? []).some((b) => b.user === "agt_maya" && b.socket != null),
  );
  check("before listening the caller hears Maya only", sameSet(audible(base, "@caller"), ["agt_maya"]) &&
    sameSet(audible(base, "agt_maya"), ["@caller"]) && audible(base, "agt_priya").length === 0,
  sayAudible(base));

  // Four windows while Maya is connected: Luis idle, admin and supervisor see
  // Maya Busy with the caller and the "Listen and coach" box.
  await waitText("agent1", "Maya connected", /Connected/i);
  await waitIdle("agent2", "Luis idle");
  check("Luis's window has no call while Maya is connected", true);
  for (const role of ["admin", "supervisor"]) {
    await gotoPage(role, "#operations", "Supervisor");
    await waitUi(role, "listen row for the call", (id) => {
      const box = Array.from(document.querySelectorAll("section.section"))
        .find((s) => (s.querySelector("h2")?.textContent || "").trim() === "Listen and coach");
      return Boolean(box && box.querySelector(`.item[data-supervise="${id}"]`));
    }, 12000, callId);
    const maya = await waitStaff(role, "Maya Chen", (r) => /Busy/.test(r) && /Inbound caller/.test(r), "Maya bridged row");
    check(`${role} window shows Maya on the call and the Listen and coach row`, /Busy/.test(maya), maya);
  }

  // ---- Priya listens.
  const sup = pages.supervisor.page;
  const listRow = sup.locator(`.item[data-supervise="${callId}"]`);
  await listRow.getByRole("button", { name: "Listen", exact: true }).click();
  await waitState("call has Priya listening", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === callId);
    return call && Array.isArray(call.listen) && call.listen.includes("agt_priya") &&
      !(call.coach ?? []).length ? call : null;
  }, 20000, 120);
  const listening = await waitRelay("relay listening with Priya", callId, (stats) =>
    sameSet(stats.listen, ["agt_priya"]) && sameSet(stats.talk, ["agt_maya"]) &&
    (stats.browsers ?? []).some((b) => b.user === "agt_priya" && b.socket != null),
  );
  check("Priya is listening and the caller hears only Maya",
    sameSet(listening.talk, ["agt_maya"]) && sameSet(listening.listen, ["agt_priya"]) &&
    listening.consult.length === 0 && listening.coach.length === 0 && listening.hold === false &&
    sameSet(audible(listening, "@caller"), ["agt_maya"]),
    { talk: listening.talk, listen: listening.listen, consult: listening.consult, coach: listening.coach, heard: sayAudible(listening) });
  check("Priya hears the caller and Maya while listening; Maya hears only the caller; Luis hears no one",
    sameSet(audible(listening, "agt_priya"), ["@caller", "agt_maya"]) &&
    sameSet(audible(listening, "agt_maya"), ["@caller"]) &&
    audible(listening, "agt_luis").length === 0,
    sayAudible(listening));

  // Four windows while Priya listens.
  await waitUi("supervisor", "listening status text", () => {
    const txt = document.body?.innerText || "";
    return /Listening\. The caller cannot hear you\./i.test(txt) &&
      Array.from(document.querySelectorAll("button")).some((b) => /Stop listening/.test(b.textContent || ""));
  });
  const supListenText = await day.pageText("supervisor");
  check("supervisor screen says listening and that the caller cannot hear her",
    /Listening\. The caller cannot hear you\./i.test(supListenText) && /Stop listening/.test(supListenText),
    supListenText.slice(0, 320));
  const mayaListenText = await day.pageText("agent1");
  check("Maya's screen still shows the connected call and does not mention Priya",
    /Connected/i.test(mayaListenText) && /Inbound caller/.test(mayaListenText) && !/Priya/.test(mayaListenText),
    mayaListenText.slice(0, 260));
  await waitIdle("agent2", "Luis still idle while listening");
  check("Luis's window has no call while Priya listens", true);
  await until("admin row while listening", async () => {
    const row = await staffRow("admin", "Maya Chen");
    return row && /Busy/.test(row) && /Inbound caller/.test(row);
  }, 10000, 150);
  check("admin window still shows Maya Busy while Priya listens", true);
  await shotRole("supervisor", "e-listen", { wait: 220 });

  // ---- Priya stops listening; the room has no listener.
  await listRow.getByRole("button", { name: "Stop listening", exact: true }).click();
  await waitState("Priya no longer listening", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === callId);
    return call && Array.isArray(call.listen) && !call.listen.includes("agt_priya") ? call : null;
  }, 15000, 120);
  const stopped = await waitRelay("relay listening stopped", callId, (stats) =>
    stats.listen.length === 0 && stats.coach.length === 0 && sameSet(stats.talk, ["agt_maya"]),
  );
  check("after Stop listening nobody is listening and the caller still hears Maya only",
    sameSet(audible(stopped, "@caller"), ["agt_maya"]) && audible(stopped, "agt_priya").length === 0,
    { talk: stopped.talk, listen: stopped.listen, coach: stopped.coach, heard: sayAudible(stopped) });

  // ---- Priya coaches Maya.
  await waitUi("supervisor", "Listen button back", () => {
    const row = document.querySelector(`.item[data-supervise="${document.querySelector(".item[data-supervise]")?.getAttribute("data-supervise")}"]`);
    return Boolean(row) && Array.from(row.querySelectorAll("button")).some((b) => (b.textContent || "").trim() === "Listen");
  });
  await listRow.getByRole("button", { name: "Coach", exact: true }).click();
  const coachedState = await waitState("call has Priya coaching Maya", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === callId);
    const hit = (call?.coach ?? []).find((c) => c.by === "agt_priya" && Array.isArray(c.to) && c.to.includes("agt_maya"));
    return hit && Array.isArray(call.listen) && !call.listen.includes("agt_priya") ? call : null;
  }, 20000, 120);
  check("state records Priya coaching only Maya", coachedState.coach.some((c) => c.by === "agt_priya" && c.to.length === 1 && c.to[0] === "agt_maya"),
    coachedState.coach);
  const coaching = await waitRelay("relay coaching Maya", callId, (stats) =>
    (stats.coach ?? []).some((c) => c.by === "agt_priya" && c.to?.includes("agt_maya")) &&
    (stats.browsers ?? []).some((b) => b.user === "agt_priya" && b.socket != null),
  );
  check("only Maya hears Priya coaching; the caller still hears only Maya",
    sameSet(coaching.talk, ["agt_maya"]) && coaching.listen.length === 0 && coaching.consult.length === 0 &&
    sameSet(audible(coaching, "@caller"), ["agt_maya"]) &&
    sameSet(audible(coaching, "agt_maya"), ["@caller", "agt_priya"]) &&
    audible(coaching, "agt_luis").length === 0,
    { talk: coaching.talk, listen: coaching.listen, consult: coaching.consult, coach: coaching.coach, heard: sayAudible(coaching) });
  check("Priya hears the caller and Maya while coaching",
    sameSet(audible(coaching, "agt_priya"), ["@caller", "agt_maya"]), sayAudible(coaching));

  // Four windows while Priya coaches.
  await waitUi("supervisor", "coaching status text", () => {
    const txt = document.body?.innerText || "";
    return /Coaching Maya Chen\. Only Maya Chen hears you; the caller cannot\./i.test(txt) &&
      Array.from(document.querySelectorAll("button")).some((b) => /Stop coaching/.test(b.textContent || ""));
  });
  const supCoachText = await day.pageText("supervisor");
  check("supervisor screen says only Maya hears her and the caller cannot",
    /Coaching Maya Chen\. Only Maya Chen hears you; the caller cannot\./i.test(supCoachText) &&
    /Stop coaching/.test(supCoachText), supCoachText.slice(0, 340));
  const mayaCoachText = await day.pageText("agent1");
  check("Maya's screen stays on the connected call while coached",
    /Connected/i.test(mayaCoachText) && /Inbound caller/.test(mayaCoachText), mayaCoachText.slice(0, 260));
  await waitIdle("agent2", "Luis still idle while coached");
  check("Luis's window has no call while Priya coaches", true);
  await until("admin row while coaching", async () => {
    const row = await staffRow("admin", "Maya Chen");
    return row && /Busy/.test(row) && /Inbound caller/.test(row);
  }, 10000, 150);
  check("admin window still shows Maya Busy while Priya coaches", true);
  await shotRole("supervisor", "e-coach", { wait: 220 });

  // ---- Priya stops coaching; the room is back to Maya alone with the caller.
  await listRow.getByRole("button", { name: "Stop coaching", exact: true }).click();
  await waitState("Priya no longer coaching", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === callId);
    return call && (!Array.isArray(call.coach) || !call.coach.some((c) => c.by === "agt_priya")) ? call : null;
  }, 15000, 120);
  const cleared = await waitRelay("relay coaching stopped", callId, (stats) =>
    stats.coach.length === 0 && stats.listen.length === 0 && sameSet(stats.talk, ["agt_maya"]),
  );
  check("after Stop coaching the caller hears Maya only and nobody else is in the room",
    sameSet(audible(cleared, "@caller"), ["agt_maya"]) && sameSet(audible(cleared, "agt_maya"), ["@caller"]) &&
    audible(cleared, "agt_priya").length === 0,
    { talk: cleared.talk, listen: cleared.listen, coach: cleared.coach, heard: sayAudible(cleared) });

  // ---- Luis becomes Available, then Maya brings him in: all three talk.
  await gotoPage("agent2", "#work", WORK_TITLE);
  await setStatus("agent2", "agt_luis", "Available");
  await gotoPage("agent1", "#work", WORK_TITLE);
  await waitText("agent1", "Maya connected before bring in", /Connected/i);
  await clickRole("agent1", 'section.callbar button:has-text("Transfer")');
  await pages.agent1.page.locator('input[aria-label="Find a person or line"]').waitFor({ state: "visible", timeout: 10000 });
  await pages.agent1.page.locator("label.pick", { hasText: "Luis Ortega" }).first().click();
  await clickRole("agent1", 'section.callbar button:has-text("Bring in")');
  const bringing = await waitState("bring-in offer to Luis", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === callId);
    return call && call.transfer?.kind === "bring_in" && call.transfer.target?.id === "agt_luis" &&
      call.transfer.state === "offering" ? call : null;
  }, 15000, 100);
  check("Maya is bringing Luis into the live call",
    bringing.transfer.kind === "bring_in" && bringing.transfer.from === "agt_maya",
    { kind: bringing.transfer.kind, from: bringing.transfer.from, to: bringing.transfer.to });
  await waitUi("agent2", "bring-in offer", () => {
    const txt = document.body?.innerText || "";
    const answer = document.querySelector("section.callbar button.answer");
    return /Bring in from Maya Chen/.test(txt) && answer && /Answer/.test(answer.textContent || "");
  });
  const luisOffer = await day.pageText("agent2");
  check("Luis sees the bring-in offer with Answer and Decline",
    /Bring in from Maya Chen/.test(luisOffer) && /Answer/.test(luisOffer) && /Decline/.test(luisOffer),
    luisOffer.slice(0, 300));
  await clickRole("agent2", "section.callbar button.answer");
  const threeCall = await waitState("Luis joined three-way call", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === callId);
    const open = (call?.parts ?? []).filter((p) => p.ended_at == null);
    const maya = open.find((p) => p.agent_id === "agt_maya");
    const luis = open.find((p) => p.agent_id === "agt_luis");
    return call && call.state === "bridged" && !call.joining && !call.transfer &&
      maya?.role === "owner" && luis?.role === "brought_in" ? call : null;
  }, 20000, 100);
  const luisPart = threeCall.parts.find((p) => p.agent_id === "agt_luis");
  check("Maya stays owner and Luis is a brought-in part", luisPart.role === "brought_in" && luisPart.ended_at == null,
    { owner: threeCall.agent_id, parts: threeCall.parts.map((p) => ({ agent: p.agent_id, role: p.role, ended: p.ended_at })) });

  const threeWay = await waitRelay("relay three-way talk", callId, (stats) =>
    sameSet(stats.talk, ["agt_maya", "agt_luis"]) && stats.hold === false &&
    (stats.listen ?? []).length === 0 && (stats.coach ?? []).length === 0 &&
    (stats.browsers ?? []).filter((b) => ["agt_maya", "agt_luis"].includes(b.user) && b.socket != null).length === 2,
  );
  check("all three hear one another in the three-way call",
    sameSet(audible(threeWay, "@caller"), ["agt_maya", "agt_luis"]) &&
    sameSet(audible(threeWay, "agt_maya"), ["@caller", "agt_luis"]) &&
    sameSet(audible(threeWay, "agt_luis"), ["@caller", "agt_maya"]),
    { talk: threeWay.talk, heard: sayAudible(threeWay), browsers: threeWay.browsers });

  // Keep all three talking for 15 seconds without anyone dropping.
  let held = threeWay;
  for (let sec = 0; sec < 15; sec += 1) {
    await sleep(1000);
    held = await waitRelay(`relay three-way held ${sec + 1}s`, callId, (stats) =>
      sameSet(stats.talk, ["agt_maya", "agt_luis"]) && stats.hold === false &&
      (stats.listen ?? []).length === 0 && (stats.coach ?? []).length === 0 &&
      (stats.browsers ?? []).filter((b) => ["agt_maya", "agt_luis"].includes(b.user) && b.socket != null).length === 2,
    5000, 120);
  }
  const after15 = await waitState("still three-way after 15s", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === callId);
    const open = (call?.parts ?? []).filter((p) => p.ended_at == null);
    return call && call.state === "bridged" && open.length === 2 ? call : null;
  }, 5000, 120);
  check("all three stayed talking for 15 seconds",
    after15.state === "bridged" &&
    sameSet(audible(held, "@caller"), ["agt_maya", "agt_luis"]) &&
    sameSet(audible(held, "agt_maya"), ["@caller", "agt_luis"]) &&
    sameSet(audible(held, "agt_luis"), ["@caller", "agt_maya"]),
    { state: after15.state, talk: held.talk, heard: sayAudible(held) });

  // Four windows during three-way talk.
  await waitText("agent1", "Maya connected three-way", /Connected/i);
  const maya3Text = await day.pageText("agent1");
  check("Maya's screen shows the connected three-way call",
    /Connected/i.test(maya3Text) && /Inbound caller/.test(maya3Text), maya3Text.slice(0, 280));
  await waitText("agent2", "Luis connected three-way", /Connected/i);
  const luis3Text = await day.pageText("agent2");
  check("Luis's screen shows the connected three-way call",
    /Connected/i.test(luis3Text) && /Inbound caller/.test(luis3Text), luis3Text.slice(0, 280));
  for (const role of ["admin", "supervisor"]) {
    await gotoPage(role, "#operations", "Supervisor");
    const maya = await waitStaff(role, "Maya Chen", (r) => /Busy/.test(r) && /Inbound caller/.test(r), "Maya three-way row");
    const luis = await waitStaff(role, "Luis Ortega", (r) => /Busy/.test(r), "Luis three-way row");
    check(`${role} window shows Maya and Luis both busy in three-way talk`,
      /Busy/.test(maya) && /Busy/.test(luis), { maya, luis });
  }
  await gotoPage("agent1", "#work", WORK_TITLE);
  await shotRole("agent1", "e-bring-in", { wait: 220 });

  // ---- Maya hangs up; both people get wrap-up and save Resolved.
  await clickRole("agent1", "section.callbar button.hangup");
  const ended = await waitState("call ended", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === callId);
    return call && call.state === "ended" && call.ended_at ? call : null;
  }, 15000, 100);
  const openLeft = (ended.parts ?? []).filter((p) => p.ended_at == null);
  check("Maya's hang up ends the call and closes both parts",
    ended.state === "ended" && ended.agent_id === "agt_maya" && openLeft.length === 0 &&
    ended.parts.length === 2 && ended.parts.every((p) => p.end_reason === "call_ended" && p.outcome == null),
    { id: ended.id, state: ended.state, parts: ended.parts.map((p) => ({ agent: p.agent_id, ended: p.ended_at, reason: p.end_reason, outcome: p.outcome })) });
  await waitUi("agent1", "Maya wrap-up", () => /Finish wrap-up/i.test(document.body?.innerText || ""));
  await waitUi("agent2", "Luis wrap-up", () => /Finish wrap-up/i.test(document.body?.innerText || ""));
  await pages.agent1.page.locator("form.notes label.pick", { hasText: "Resolved" }).first().click();
  await clickRole("agent1", "form.notes button.primary");
  await waitState("Maya outcome saved", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === callId);
    const part = (call?.parts ?? []).find((p) => p.agent_id === "agt_maya");
    const maya = state.snapshot?.agents?.find((a) => a.id === "agt_maya");
    return part?.outcome === "Resolved" && maya?.status === "Available" ? state : null;
  }, 15000, 120);
  await pages.agent2.page.locator("form.notes label.pick", { hasText: "Resolved" }).first().click();
  await clickRole("agent2", "form.notes button.primary");
  await waitState("Luis outcome saved", (state) => {
    const live = (state.snapshot?.calls ?? []).some((c) => c.id === callId);
    const luis = state.snapshot?.agents?.find((a) => a.id === "agt_luis");
    return !live && luis?.status === "Available" ? state : null;
  }, 15000, 120);
  const done = await until("finished call saved", async () => {
    const finished = await finishedState();
    const call = (finished.calls ?? []).find((c) => c.id === callId);
    const mayaPart = (call?.parts ?? []).find((p) => p.agent_id === "agt_maya");
    const luisPart = (call?.parts ?? []).find((p) => p.agent_id === "agt_luis");
    return call && call.disposition === "Resolved" && mayaPart?.outcome === "Resolved" && luisPart?.outcome === "Resolved" ? call : null;
  }, 15000, 120);
  check("both people save Resolved and both are free again",
    done.disposition === "Resolved" && done.parts.every((p) => p.outcome === "Resolved"),
    { disposition: done.disposition, parts: done.parts.map((p) => ({ agent: p.agent_id, outcome: p.outcome })) });

  // Four windows after the call: both idle, admin and supervisor see both
  // Available, and History shows the call with Maya and Resolved.
  await gotoPage("agent1", "#work", WORK_TITLE);
  await waitIdle("agent1", "Maya idle after wrap-up");
  await gotoPage("agent2", "#work", WORK_TITLE);
  await waitIdle("agent2", "Luis idle after call");
  for (const role of ["admin", "supervisor"]) {
    await gotoPage(role, "#operations", "Supervisor");
    const maya = await waitStaff(role, "Maya Chen", (r) => /Available/.test(r), "Maya Available row");
    const luis = await waitStaff(role, "Luis Ortega", (r) => /Available/.test(r), "Luis Available row");
    check(`${role} window shows Maya and Luis free after the call`,
      /Available/.test(maya) && /Available/.test(luis), { maya, luis });
  }
  for (const role of ["admin", "supervisor", "agent1", "agent2"]) {
    await gotoPage(role, "#history", "History");
    const row = await until(`${role} history row`, async () => {
      const text = await pages[role].page.evaluate((id) => {
        const rows = Array.from(document.querySelectorAll("details.record"));
        const hit = rows.find((r) => (r.textContent || "").includes(id));
        return hit ? (hit.textContent || "").replace(/\s+/g, " ").trim() : null;
      }, callId);
      return text && /Inbound caller/.test(text) && /Maya Chen/.test(text) && /Resolved/.test(text) ? text : null;
    }, 15000, 200);
    check(`${role} window history shows Maya and Resolved`,
      /Inbound caller/.test(row) && /Maya Chen/.test(row) && /Resolved/.test(row), row.slice(0, 300));
  }
  note("supervised and brought-in call", { callId, phone });

  expectAudit.push(
    { action: "call.answer", userId: "person_maya" },
    { action: "supervision.started", userId: "person_priya" },
    { action: "supervision.ended", userId: "person_priya" },
    { action: "supervision.mode_changed", userId: "person_priya" },
    { action: "call.bringIn", userId: "person_maya" },
    { action: "call.answer", userId: "person_luis" },
    { action: "call.hangUp", userId: "person_maya" },
    { action: "call.saveOutcome", userId: "person_maya" },
    { action: "call.saveOutcome", userId: "person_luis" },
  );
  await sleep(150);
}
