// Step f: admin changes Maya's role during a live call, then later removes
// Maya during another call where Luis is brought in. The first call keeps
// going; the second stays with Luis.
export async function run(day) {
  const {
    check, note, until, sleep, pages, inbound, waitGather, waitState,
    pressDigits, safeRoomStats, gotoPage, shotRole, setStatus, expectAudit,
    waitUi, waitIdle, clickRole, finishedState, auditEntries, apiGet,
    WORK_TITLE, ORIGIN,
  } = day;

  const sameSet = (list, want) =>
    Array.isArray(list) && list.length === want.length && want.every((x) => list.includes(x));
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

  // Same audible rules as step e: caller hears talk only; talk staff hear the
  // caller and talk peers; listeners/coaches hear caller and talk.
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
    luis: audible(stats, "agt_luis"),
  });

  // ---- Staff: Maya Available, Luis Away, Priya Away.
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

  // ---- First call reaches Maya and is answered in the browser.
  const phone = "+12028675421";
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
  check("first call rings for Maya only", offered.offered_agent_id === "agt_maya",
    { id: offered.id, state: offered.state, offered: offered.offered_agent_id });
  await waitUi("agent1", "answer button visible", () => Boolean(document.querySelector("section.callbar button.answer")));
  await clickRole("agent1", "section.callbar button.answer");
  const bridged = await waitState("Maya bridged", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.caller_number === phone);
    return call && call.state === "bridged" && call.agent_id === "agt_maya" && call.connected_at ? call : null;
  }, 15000, 100);
  const callId = bridged.id;
  const live = await waitRelay("relay caller with Maya only", callId, (stats) =>
    stats.telnyxReady && stats.hold === false && sameSet(stats.talk, ["agt_maya"]) &&
    (stats.browsers ?? []).some((b) => b.user === "agt_maya" && b.socket != null),
  );
  check("before the role change the caller hears Maya and Maya hears the caller",
    sameSet(audible(live, "@caller"), ["agt_maya"]) && sameSet(audible(live, "agt_maya"), ["@caller"]),
    { talk: live.talk, heard: sayAudible(live) });

  // ---- Admin changes Maya's role to Supervisor through #setup PeoplePanel.
  await gotoPage("admin", "#setup", "Setup · Contact Center");
  await waitUi("admin", "Maya row in PeoplePanel", () => Array.from(
    document.querySelectorAll("section.access-people tr"),
  ).some((r) => /Maya Chen/.test(r.textContent || "")), 15000);
  const peopleBefore = await apiGet("/api/people");
  const mayaBefore = (peopleBefore.people ?? []).find((p) => p.display_name === "Maya Chen");
  check("Maya starts as an agent", mayaBefore?.role === "agent", { role: mayaBefore?.role ?? null });
  const mayaBeforeUi = await pages.agent1.page.evaluate(() => ({
    role: document.querySelector(".me-role")?.textContent?.trim() || "",
    nav: Array.from(document.querySelectorAll('nav[aria-label="Pages"] a')).map((a) => (a.textContent || "").trim()),
  }));
  check("Maya's window starts as Agent without the Supervisor page",
    mayaBeforeUi.role === "Agent" && !mayaBeforeUi.nav.includes("Supervisor"), mayaBeforeUi);

  await pages.admin.page.locator('button[aria-label="Change role for Maya Chen"]').click();
  const roleForm = pages.admin.page.locator('form[aria-label="Change role for Maya Chen"]');
  await roleForm.waitFor({ state: "visible", timeout: 10000 });
  await roleForm.locator("select").selectOption("supervisor");
  await roleForm.getByRole("button", { name: "Save role", exact: true }).click();
  const savedRole = await until("admin saved Maya role", async () => {
    const txt = await day.pageText("admin");
    if (!/Role saved for Maya Chen/.test(txt)) return null;
    const data = await apiGet("/api/people");
    const maya = (data.people ?? []).find((p) => p.display_name === "Maya Chen");
    const row = await pages.admin.page.evaluate(() => {
      const r = Array.from(document.querySelectorAll("section.access-people tr"))
        .find((tr) => /Maya Chen/.test(tr.textContent || ""));
      return r ? (r.innerText || "").replace(/\s+/g, " ").trim() : "";
    });
    return maya?.role === "supervisor" && /Supervisor/.test(row) ? { maya, row } : null;
  }, 15000, 150);
  check("People setup shows Maya changed to Supervisor",
    savedRole.maya.role === "supervisor" && /Supervisor/.test(savedRole.row), savedRole.row.slice(0, 160));
  await shotRole("admin", "f-role-setup", { scrollSelector: "section.access-people", wait: 220 });

  // The call does not notice the role change; Maya's window updates its
  // permissions and shows the Supervisor page on the next session poll.
  const stillLive = await waitRelay("relay still Maya only after role change", callId, (stats) =>
    stats.telnyxReady && stats.hold === false && sameSet(stats.talk, ["agt_maya"]),
  );
  check("the live call keeps going after Maya becomes a supervisor",
    sameSet(audible(stillLive, "@caller"), ["agt_maya"]) && sameSet(audible(stillLive, "agt_maya"), ["@caller"]),
    { talk: stillLive.talk, heard: sayAudible(stillLive) });
  const mayaAfterUi = await until("Maya window shows Supervisor role", async () => {
    const info = await pages.agent1.page.evaluate(() => ({
      role: document.querySelector(".me-role")?.textContent?.trim() || "",
      nav: Array.from(document.querySelectorAll('nav[aria-label="Pages"] a')).map((a) => (a.textContent || "").trim()),
      text: document.body?.innerText || "",
    }));
    return info.role === "Supervisor" && info.nav.includes("Supervisor") &&
      /Connected/i.test(info.text) && /Inbound caller/.test(info.text) ? info : null;
  }, 25000, 200);
  check("Maya's window updates to Supervisor with the Supervisor page while still connected",
    mayaAfterUi.role === "Supervisor" && mayaAfterUi.nav.includes("Supervisor") &&
    /Connected/i.test(mayaAfterUi.text), { role: mayaAfterUi.role, nav: mayaAfterUi.nav });
  await waitRelay("relay after Maya UI poll", callId, (stats) =>
    stats.telnyxReady && stats.hold === false && sameSet(stats.talk, ["agt_maya"]),
  );
  await shotRole("agent1", "f-role-live", { wait: 220 });

  // ---- Maya hangs up and saves Resolved; she is free again.
  await clickRole("agent1", "section.callbar button.hangup");
  await waitState("first call ended", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === callId);
    return call && call.state === "ended" && call.ended_at ? call : null;
  }, 15000, 100);
  await waitUi("agent1", "Maya wrap-up", () => /Finish wrap-up/i.test(document.body?.innerText || ""));
  await pages.agent1.page.locator("form.notes label.pick", { hasText: "Resolved" }).first().click();
  await clickRole("agent1", "form.notes button.primary");
  await waitState("Maya outcome saved", (state) => {
    const liveCall = (state.snapshot?.calls ?? []).some((c) => c.id === callId);
    const maya = state.snapshot?.agents?.find((a) => a.id === "agt_maya");
    return !liveCall && maya?.status === "Available" ? state : null;
  }, 15000, 120);
  const firstDone = await until("first finished call", async () => {
    const fin = await finishedState();
    const call = (fin.calls ?? []).find((c) => c.id === callId);
    return call?.disposition === "Resolved" ? call : null;
  }, 15000, 120);
  check("first call finishes with Resolved after the role change",
    firstDone.disposition === "Resolved", { id: firstDone.id, disposition: firstDone.disposition });

  // ---- Second call rings Maya alone, then Luis is brought in.
  const phone2 = "+12028675422";
  const fake2 = inbound(phone2);
  const cc2 = fake2.call_control_id;
  await waitGather(cc2);
  pressDigits(cc2, "1");
  const offered2 = await waitState("second call offered to Maya", (state) => {
    const call = (state.snapshot?.calls ?? []).find(
      (c) => c.caller_number === phone2 && c.queue_id === "q_intake" && c.state === "agent_ringing",
    );
    return call && call.offered_agent_id === "agt_maya" ? call : null;
  }, 15000, 100);
  check("second call rings for Maya only", offered2.offered_agent_id === "agt_maya",
    { id: offered2.id, state: offered2.state });
  await waitUi("agent1", "second answer button visible", () => Boolean(document.querySelector("section.callbar button.answer")));
  await clickRole("agent1", "section.callbar button.answer");
  const bridged2 = await waitState("Maya bridged on second call", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.caller_number === phone2);
    return call && call.state === "bridged" && call.agent_id === "agt_maya" && call.connected_at ? call : null;
  }, 15000, 100);
  const callId2 = bridged2.id;
  await waitRelay("relay Maya only on second call", callId2, (stats) =>
    stats.telnyxReady && stats.hold === false && sameSet(stats.talk, ["agt_maya"]),
  );

  await gotoPage("agent2", "#work", WORK_TITLE);
  await setStatus("agent2", "agt_luis", "Available");
  await gotoPage("agent1", "#work", WORK_TITLE);
  await waitText("agent1", "Maya connected before bring in", /Connected/i);
  await clickRole("agent1", 'section.callbar button:has-text("Transfer")');
  await pages.agent1.page.locator('input[aria-label="Find a person or line"]').waitFor({ state: "visible", timeout: 10000 });
  await pages.agent1.page.locator("label.pick", { hasText: "Luis Ortega" }).first().click();
  await clickRole("agent1", 'section.callbar button:has-text("Bring in")');
  await waitState("bring-in offer to Luis", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === callId2);
    return call && call.transfer?.kind === "bring_in" && call.transfer.target?.id === "agt_luis" &&
      call.transfer.state === "offering" ? call : null;
  }, 15000, 100);
  await waitUi("agent2", "bring-in offer", () => {
    const txt = document.body?.innerText || "";
    const answer = document.querySelector("section.callbar button.answer");
    return /Bring in from Maya Chen/.test(txt) && answer && /Answer/.test(answer.textContent || "");
  });
  await clickRole("agent2", "section.callbar button.answer");
  const three = await waitState("Luis joined second call", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === callId2);
    const open = (call?.parts ?? []).filter((p) => p.ended_at == null);
    const maya = open.find((p) => p.agent_id === "agt_maya");
    const luis = open.find((p) => p.agent_id === "agt_luis");
    return call && call.state === "bridged" && !call.joining && !call.transfer &&
      maya?.role === "owner" && luis?.role === "brought_in" ? call : null;
  }, 20000, 100);
  check("Maya stays owner with Luis brought into the second call",
    three.agent_id === "agt_maya" && three.parts.filter((p) => p.ended_at == null).length === 2,
    { owner: three.agent_id, parts: three.parts.map((p) => ({ agent: p.agent_id, role: p.role, ended: p.ended_at })) });
  const both = await waitRelay("relay three-way on second call", callId2, (stats) =>
    sameSet(stats.talk, ["agt_maya", "agt_luis"]) && stats.hold === false &&
    (stats.browsers ?? []).filter((b) => ["agt_maya", "agt_luis"].includes(b.user) && b.socket != null).length === 2,
  );
  check("all three hear one another before Maya is removed",
    sameSet(audible(both, "@caller"), ["agt_maya", "agt_luis"]) &&
    sameSet(audible(both, "agt_maya"), ["@caller", "agt_luis"]) &&
    sameSet(audible(both, "agt_luis"), ["@caller", "agt_maya"]),
    { talk: both.talk, heard: sayAudible(both) });

  // ---- Admin removes Maya through #setup while the second call is live.
  await gotoPage("admin", "#setup", "Setup · Contact Center");
  await waitUi("admin", "Maya row before removal", () => Array.from(
    document.querySelectorAll("section.access-people tr"),
  ).some((r) => /Maya Chen/.test(r.textContent || "")), 15000);
  await pages.admin.page.locator('button[aria-label="Remove Maya Chen"]').click();
  const confirm = pages.admin.page.locator('[aria-label="Confirm remove Maya Chen"]');
  await confirm.waitFor({ state: "visible", timeout: 10000 });
  const confirmText = (await confirm.innerText()).replace(/\s+/g, " ").trim();
  check("the remove confirmation explains what happens to a live inbound call",
    /Inbound call/.test(confirmText) && /goes back to the line/.test(confirmText) && /colleague/.test(confirmText),
    confirmText.slice(0, 240));
  await confirm.locator("button.primary").click();

  const removedRow = await until("admin sees Maya removed", async () => {
    const txt = await day.pageText("admin");
    if (!/Removed Maya Chen\. Their access ended\./.test(txt)) return null;
    const row = await pages.admin.page.evaluate(() => {
      const r = Array.from(document.querySelectorAll("section.access-people tr"))
        .find((tr) => /Maya Chen/.test(tr.textContent || ""));
      return r ? (r.innerText || "").replace(/\s+/g, " ").trim() : "";
    });
    const data = await apiGet("/api/people");
    const maya = (data.people ?? []).find((p) => p.display_name === "Maya Chen");
    return maya && maya.active === false && /Inactive/.test(row) ? { maya, row } : null;
  }, 15000, 150);
  check("People setup shows Maya inactive with access ended",
    removedRow.maya.active === false && /Inactive/.test(removedRow.row), removedRow.row.slice(0, 180));

  const promoted = await waitState("call stays with Luis as owner", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === callId2);
    if (!call || call.state !== "bridged" || call.agent_id !== "agt_luis") return null;
    const parts = call.parts ?? [];
    const mayaPart = parts.find((p) => p.agent_id === "agt_maya");
    const luisPart = parts.find((p) => p.agent_id === "agt_luis");
    return mayaPart?.ended_at && mayaPart.end_reason === "removed" && mayaPart.outcome != null &&
      luisPart?.role === "owner" && luisPart.ended_at == null ? call : null;
  }, 15000, 100);
  const promotedMayaPart = promoted.parts.find((p) => p.agent_id === "agt_maya");
  const promotedLuisPart = promoted.parts.find((p) => p.agent_id === "agt_luis");
  check("removing Maya leaves the caller with Luis as the new owner",
    promoted.state === "bridged" && promoted.agent_id === "agt_luis" &&
    promotedLuisPart.role === "owner" && promotedLuisPart.ended_at == null &&
    promotedMayaPart.end_reason === "removed" && promotedMayaPart.outcome != null,
    { state: promoted.state, owner: promoted.agent_id, maya: { end: promotedMayaPart.end_reason, outcome: promotedMayaPart.outcome }, luis: { role: promotedLuisPart.role, ended: promotedLuisPart.ended_at } });

  const backToLuis = await waitRelay("relay caller back with Luis only", callId2, (stats) =>
    stats.telnyxReady && stats.hold === false && sameSet(stats.talk, ["agt_luis"]) &&
    (stats.browsers ?? []).filter((b) => ["agt_maya", "agt_luis"].includes(b.user) && b.socket != null).length === 1,
  );
  check("after the removal the caller hears Luis only and Luis hears the caller",
    sameSet(audible(backToLuis, "@caller"), ["agt_luis"]) &&
    sameSet(audible(backToLuis, "agt_luis"), ["@caller"]) &&
    audible(backToLuis, "agt_maya").length === 0,
    { talk: backToLuis.talk, heard: sayAudible(backToLuis), browsers: backToLuis.browsers });

  // Luis sees he owns the call now; Maya's window and session end at once.
  const luisOwnText = await waitText("agent2", "Luis owns call notice", /You own the call now|Connected/i, 10000);
  check("Luis's window shows the connected call after taking over",
    /Connected/i.test(luisOwnText) && /Inbound caller/.test(luisOwnText), luisOwnText.slice(0, 300));
  const meRes = await pages.agent1.context.request.get(ORIGIN + "/api/auth/me");
  const meData = await meRes.json().catch(() => null);
  check("Maya's session is revoked after removal",
    meRes.status() === 401 && meData?.code === "ACCESS_ENDED",
    { status: meRes.status(), code: meData?.code ?? null });
  const mayaGoneText = await until("Maya window shows access ended", async () => {
    const txt = await pages.agent1.page.evaluate(() => document.body?.innerText || "");
    return /Access ended/i.test(txt) && /Sign in/i.test(txt) ? txt : null;
  }, 15000, 150);
  check("Maya's window ends with an access-ended screen",
    /Access ended/i.test(mayaGoneText) && /access was removed/i.test(mayaGoneText), mayaGoneText.slice(0, 240));
  await shotRole("agent2", "f-removed-colleague", { wait: 220 });

  // Admin and supervisor windows show Luis on the call and Maya offline.
  for (const role of ["admin", "supervisor"]) {
    await gotoPage(role, "#operations", "Supervisor");
    const luis = await waitStaff(role, "Luis Ortega", (r) => /Busy/.test(r) && /Inbound caller/.test(r), "Luis Busy after removal");
    const maya = await staffRow(role, "Maya Chen");
    check(`${role} window shows Luis on the call and Maya off the call`,
      /Busy/.test(luis) && (!maya || !/Busy/.test(maya)), { luis, maya });
  }

  // ---- Luis hangs up and saves Resolved; the call finishes cleanly.
  await gotoPage("agent2", "#work", WORK_TITLE);
  await waitUi("agent2", "Luis live call controls", () => Boolean(document.querySelector("section.callbar button.hangup")), 10000);
  await clickRole("agent2", "section.callbar button.hangup");
  const ended2 = await waitState("second call ended", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === callId2);
    return call && call.state === "ended" && call.ended_at ? call : null;
  }, 15000, 100);
  check("the second call ends after Luis hangs up",
    ended2.state === "ended" && ended2.parts.filter((p) => p.ended_at == null).length === 0,
    { id: ended2.id, parts: ended2.parts.map((p) => ({ agent: p.agent_id, ended: p.ended_at, reason: p.end_reason, outcome: p.outcome })) });
  await waitUi("agent2", "Luis wrap-up", () => /Finish wrap-up/i.test(document.body?.innerText || ""));
  await pages.agent2.page.locator("form.notes label.pick", { hasText: "Resolved" }).first().click();
  await clickRole("agent2", "form.notes button.primary");
  await waitState("Luis outcome saved after promotion", (state) => {
    const liveCall = (state.snapshot?.calls ?? []).some((c) => c.id === callId2);
    const luis = state.snapshot?.agents?.find((a) => a.id === "agt_luis");
    return !liveCall && luis?.status === "Available" ? state : null;
  }, 15000, 120);
  await waitIdle("agent2", "Luis idle after promoted call");
  const secondDone = await until("second finished call", async () => {
    const fin = await finishedState();
    const call = (fin.calls ?? []).find((c) => c.id === callId2);
    const luisPart = (call?.parts ?? []).find((p) => p.agent_id === "agt_luis");
    const mayaPart = (call?.parts ?? []).find((p) => p.agent_id === "agt_maya");
    return call && call.disposition === "Resolved" && luisPart?.outcome === "Resolved" && mayaPart?.outcome ? call : null;
  }, 15000, 120);
  check("the call Luis took over finishes Resolved with both parts recorded",
    secondDone.disposition === "Resolved" &&
    secondDone.parts.find((p) => p.agent_id === "agt_luis")?.outcome === "Resolved" &&
    secondDone.parts.find((p) => p.agent_id === "agt_maya")?.end_reason === "removed",
    { disposition: secondDone.disposition, parts: secondDone.parts.map((p) => ({ agent: p.agent_id, reason: p.end_reason, outcome: p.outcome })) });

  // ---- Audit: role change, removal and call removal all carry the admin.
  const freshAudit = (await auditEntries()).filter((entry) => Number(entry.id) > day.auditMark);
  const hasAudit = (action, userId, resource) => freshAudit.some(
    (entry) => entry.action === action && entry.user_id === userId && (!resource || entry.resource === resource),
  );
  check("audit records the role change, the removal and the call removal with the people",
    hasAudit("user.role_changed", "person_dana", "person_maya") &&
    hasAudit("user.removed", "person_dana", "person_maya") &&
    hasAudit("access.removed_from_call", "person_dana", callId2),
    freshAudit.filter((e) => ["user.role_changed", "user.removed", "access.removed_from_call"].includes(e.action))
      .map((e) => ({ action: e.action, user: e.user_id, resource: e.resource })));

  // Put Maya back so the rest of the day has two working agents again.
  await gotoPage("admin", "#setup", "Setup · Contact Center");
  await waitUi("admin", "Maya row ready to restore", () => Array.from(
    document.querySelectorAll("section.access-people tr"),
  ).some((r) => /Maya Chen/.test(r.textContent || "") && /Inactive/.test(r.textContent || "")), 15000);
  await pages.admin.page.locator('button[aria-label="Restore Maya Chen"]').click();
  const restored = await until("admin restored Maya", async () => {
    try {
      return await pages.admin.page.evaluate(() => {
        const temp = document.querySelector(".access-temp-password")?.textContent?.trim() || "";
        const text = (document.body?.innerText || "").replace(/\s+/g, " ");
        return temp && /Restored Maya Chen/.test(text) ? { temp } : null;
      });
    } catch { return null; }
  }, 15000, 150);
  check("admin restores Maya and gets one temporary password", restored.temp.length >= 8, restored.temp.length);
  const changeMayaRole = pages.admin.page.locator('button[aria-label="Change role for Maya Chen"]');
  if (await changeMayaRole.count()) {
    await changeMayaRole.click();
    const roleForm = pages.admin.page.locator('form[aria-label="Change role for Maya Chen"]');
    await roleForm.waitFor({ state: "visible", timeout: 10000 });
    await roleForm.locator("select").selectOption("agent");
    await roleForm.getByRole("button", { name: "Save role", exact: true }).click();
  }
  const restoredAgent = await until("Maya restored as an agent", async () => {
    const data = await apiGet("/api/people");
    const maya = (data.people ?? []).find((p) => p.display_name === "Maya Chen");
    return maya?.active && maya?.role === "agent" ? maya : null;
  }, 15000, 150);
  check("Maya is active again as an agent", restoredAgent.active === true && restoredAgent.role === "agent",
    { active: restoredAgent.active, role: restoredAgent.role });
  await pages.agent1.context.clearCookies();
  await day.signInAgain("agent1", restored.temp);
  await day.startPhone("agent1");
  await gotoPage("agent1", "#work", WORK_TITLE);
  await setStatus("agent1", "agt_maya", "Available");
  check("Maya is signed in again and ready for the next step", true);

  // The browser logs the 401 from the revoked session as a failed resource;
  // that 401 is the expected proof her session ended.
  day.ignoreConsoleError("agent1", "status of 401");
  note("role change and mid-call removal", { callId, callId2, phone, phone2 });
  expectAudit.push(
    { action: "call.answer", userId: "person_maya" },
    { action: "user.role_changed", userId: "person_dana" },
    { action: "call.hangup", userId: "person_maya" },
    { action: "call.dispose", userId: "person_maya" },
    { action: "call.bringIn", userId: "person_maya" },
    { action: "call.answer", userId: "person_luis" },
    { action: "user.removed", userId: "person_dana" },
    { action: "access.removed_from_call", userId: "person_dana" },
    { action: "call.hangUp", userId: "person_luis" },
    { action: "call.saveOutcome", userId: "person_luis" },
  );
  await sleep(150);
}
