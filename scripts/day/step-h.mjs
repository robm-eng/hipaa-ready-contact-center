// Step h: close a line while a caller is waiting. The waiting caller stays
// queued and can still be served; a new caller hears the closed message and
// is not queued. Then everyone signs out from the screen.
import { withinBusinessHours } from "../../lib/routing.mjs";

export async function run(day) {
  const {
    check, note, until, sleep, pages, inbound, waitGather, waitState,
    pressDigits, snapshot, apiPost, safeRoomStats, gotoPage, shotRole,
    setStatus, expectAudit, waitUi, clickRole, finishedState, auditEntries,
    WORK_TITLE, ORIGIN, PEOPLE,
  } = day;

  const sameSet = (list, want) =>
    Array.isArray(list) && list.length === want.length && want.every((x) => list.includes(x));
  const waitText = (role, label, pattern, timeout = 15000) =>
    until(`${role} ${label}`, async () => {
      const txt = await day.pageText(role);
      return pattern.test(txt) ? txt : null;
    }, timeout, 120);
  const phoneReady = (role) => until(`${role} phone ready`, async () => {
    try {
      return await pages[role].page.evaluate(
        () => document.querySelector('button.sp-chip[data-status="ready"]') !== null,
      );
    } catch { return false; }
  }, 25000, 150);
  function audible(stats, listener) {
    const talk = stats.talk ?? [];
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
      return [...out].sort();
    }
    return [];
  }

  // Business hours that are open now, and ones that are closed now (six to
  // seven hours ahead, every day, UTC).
  const utcHour = new Date().getUTCHours();
  const clock = (h) => `${String((h + 24) % 24).padStart(2, "0")}:00`;
  const openHours = {
    days: [0, 1, 2, 3, 4, 5, 6], open: clock(utcHour - 1), close: clock(utcHour + 2), timezone: "UTC",
  };
  const closedHours = {
    days: [0, 1, 2, 3, 4, 5, 6], open: clock(utcHour + 6), close: clock(utcHour + 7), timezone: "UTC",
  };
  check("the open hours contain now and the closed hours do not",
    withinBusinessHours(openHours, Date.now()) === true &&
    withinBusinessHours(closedHours, Date.now()) === false,
    { openHours, closedHours, now: new Date().toISOString() });

  // Keep both agents off the phones so the caller waits.
  for (const [role, agentId] of [["agent1", "agt_maya"], ["agent2", "agt_luis"], ["supervisor", "agt_priya"]]) {
    await gotoPage(role, "#work", WORK_TITLE);
    await setStatus(role, agentId, "Away");
  }
  await phoneReady("agent1");
  await phoneReady("agent2");

  const savedOpen = await apiPost("/api/lines", {
    lineId: "q_intake",
    settings: {
      business_hours: openHours,
      after_hours_message: "The intake line is closed. Call back during open hours.",
      max_wait_seconds: 600,
      max_waiting: null,
      overflow_queue_id: null,
    },
  });
  check("intake line saved open with an after-hours message",
    savedOpen.ok && savedOpen.status === 200, `${savedOpen.status} ${JSON.stringify(savedOpen.data).slice(0, 240)}`);
  await waitState("intake line open", (state) => {
    const line = (state.snapshot?.queues ?? []).find((q) => q.id === "q_intake");
    return line && withinBusinessHours(line.business_hours, Date.now()) ? line : null;
  });
  expectAudit.push({ action: "lines.save_settings", userId: "person_dana" });

  // A caller waits on intake.
  const phone1 = "+12028675441";
  const fake1 = inbound(phone1);
  const cc1 = fake1.call_control_id;
  await waitGather(cc1);
  pressDigits(cc1, "1");
  const waiting = await waitState("first caller queued on intake", (state) => {
    const call = (state.snapshot?.calls ?? []).find(
      (c) => c.caller_number === phone1 && c.state === "queued" && c.queue_id === "q_intake",
    );
    return call || null;
  }, 15000, 100);
  const callId = waiting.id;
  const waitStats = await safeRoomStats(callId);
  check("the waiting caller hears no staff and has no staff in their room",
    waitStats && !(waitStats.talk ?? []).some((u) => /^agt_/.test(u)) &&
    !(waitStats.consult ?? []).some((u) => /^agt_/.test(u)) &&
    (waitStats.browsers ?? []).every((b) => !/^agt_/.test(b.user)),
    { talk: waitStats?.talk, consult: waitStats?.consult, browsers: waitStats?.browsers?.map((b) => b.user) });

  async function workInfo(role) {
    return pages[role].page.evaluate(() => {
      const worklist = document.querySelector(".worklist");
      const box = (title) => Array.from(document.querySelectorAll("section.section", worklist || document))
        .find((s) => (s.querySelector("h2")?.textContent || "").trim() === title) || null;
      const waiting = box("Waiting");
      return {
        waitingCount: waiting ? (waiting.querySelector(".count")?.textContent || "").trim() : null,
        waitingItems: waiting ? waiting.querySelectorAll(".item").length : 0,
      };
    });
  }
  for (const role of ["admin", "supervisor", "agent1", "agent2"]) {
    await gotoPage(role, "#work", WORK_TITLE);
    await waitUi(role, "one waiting visible", () => {
      const worklist = document.querySelector(".worklist");
      const boxes = Array.from(document.querySelectorAll("section.section", worklist || document));
      const waiting = boxes.find((s) => (s.querySelector("h2")?.textContent || "").trim() === "Waiting");
      return waiting && (waiting.textContent || "").includes("1");
    }, 12000);
    const info = await workInfo(role);
    check(`${role} window shows 1 waiting`, info.waitingCount === "1" && info.waitingItems === 1, info);
  }

  // Close the intake line while the caller waits.
  const savedClosed = await apiPost("/api/lines", { lineId: "q_intake", settings: { business_hours: closedHours } });
  check("intake line saved closed", savedClosed.ok && savedClosed.status === 200,
    `${savedClosed.status} ${JSON.stringify(savedClosed.data).slice(0, 240)}`);
  const closedLine = await waitState("intake line closed", (state) => {
    const line = (state.snapshot?.queues ?? []).find((q) => q.id === "q_intake");
    return line && withinBusinessHours(line.business_hours, Date.now()) === false ? line : null;
  });
  check("the saved line hours are closed for now",
    withinBusinessHours(closedLine.business_hours, Date.now()) === false,
    { hours: closedLine.business_hours, now: new Date().toISOString() });

  await sleep(1200);
  const stillWaiting = await waitState("waiting caller stays queued after close", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === callId);
    return call && call.state === "queued" && call.queue_id === "q_intake" && !call.ended_at ? call : null;
  }, 5000, 120);
  check("closing the line leaves the waiting caller queued on intake",
    stillWaiting.state === "queued" && stillWaiting.queue_id === "q_intake",
    { id: stillWaiting.id, state: stillWaiting.state, queue: stillWaiting.queue_id });

  // Setup shows the closed hours and message in plain words.
  await gotoPage("admin", "#setup", "Setup · Contact Center");
  await waitUi("admin", "line settings shown", () => document.querySelectorAll("section.lines-limits").length >= 3, 15000);
  const setupIntake = await pages.admin.page.evaluate(() => {
    const form = Array.from(document.querySelectorAll("section.lines-limits"))
      .find((f) => /General Support/.test(f.textContent || ""));
    if (!form) return null;
    return {
      text: (form.textContent || "").replace(/\s+/g, " ").trim().slice(0, 260),
      values: Array.from(form.querySelectorAll("input, select")).map((el) => el.value),
    };
  });
  check("Setup shows the closed intake hours and after-hours message",
    setupIntake && setupIntake.values.includes("The intake line is closed. Call back during open hours."),
    setupIntake);
  await shotRole("admin", "h-closed-line-setup", { scrollSelector: "section.lines-limits", wait: 220 });
  await gotoPage("agent1", "#work", WORK_TITLE);
  await shotRole("agent1", "h-closed-with-waiting", { wait: 220 });

  // A new caller to the closed line hears after hours, the offer and goodbye,
  // and is not queued.
  const phone2 = "+12028675442";
  const fake2 = inbound(phone2);
  const cc2 = fake2.call_control_id;
  await waitGather(cc2);
  pressDigits(cc2, "1");
  const closedCall = await waitState("after-hours caller recorded", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.caller_number === phone2);
    return call && call.line_result === "line_closed" ? call : null;
  }, 15000, 80);
  const closedStats = await until("after-hours clips", async () => {
    const out = await safeRoomStats(closedCall.id);
    return out && Array.isArray(out.say) && out.say.includes("after_hours") ? out : null;
  }, 10000, 60);
  check("a new caller on the closed line hears after_hours then the offer and closing",
    closedStats.say.includes("after_hours") && closedStats.say.includes("callback_offer") &&
    closedStats.say.includes("closing") && closedCall.queue_id == null,
    { say: closedStats.say, queue: closedCall.queue_id ?? null, lineResult: closedCall.line_result ?? null });
  await until("after-hours caller ended", async () => {
    const snap = await snapshot();
    const call = (snap.calls ?? []).find((c) => c.id === closedCall.id);
    return !call || call.state === "ended";
  }, 12000, 120);
  const afterClose = await snapshot();
  check("the closed line left the waiting caller queued and added no new waiter or callback",
    (afterClose.calls ?? []).filter((c) => c.state === "queued").length === 1 &&
    (afterClose.calls ?? []).find((c) => c.id === callId)?.queue_id === "q_intake" &&
    !(afterClose.callbacks ?? []).some((c) => c.phone === phone2),
    { waiting: (afterClose.calls ?? []).filter((c) => c.state === "queued").map((c) => c.id),
      callbacks: (afterClose.callbacks ?? []).map((c) => c.phone) });

  // Maya becomes Available and serves the caller who was already waiting.
  // The waiting caller is offered to her at once, so her status moves to Busy
  // before a strict "Available" wait can see it; wait for the offer instead.
  await gotoPage("agent1", "#work", WORK_TITLE);
  await pages.agent1.page.selectOption('select[aria-label="Availability"]', "Available");
  const offered = await waitState("waiting caller offered to Maya after close", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === callId);
    return call && call.state === "agent_ringing" && call.offered_agent_id === "agt_maya" ? call : null;
  }, 15000, 100);
  check("the caller who waited on the closed line is still offered to Maya",
    offered.state === "agent_ringing" && offered.offered_agent_id === "agt_maya",
    { id: offered.id, state: offered.state, offered: offered.offered_agent_id });
  await waitUi("agent1", "answer button", () => Boolean(document.querySelector("section.callbar button.answer")));
  await clickRole("agent1", "section.callbar button.answer");
  const bridged = await waitState("Maya bridged to waiting caller", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === callId);
    return call && call.state === "bridged" && call.agent_id === "agt_maya" && call.connected_at ? call : null;
  }, 15000, 100);
  const live = await until("relay caller with Maya", async () => {
    const stats = await safeRoomStats(callId);
    return stats && stats.telnyxReady && stats.hold === false && sameSet(stats.talk, ["agt_maya"]) ? stats : null;
  }, 15000, 80);
  check("while the line is closed the waiting caller is served; caller and Maya hear each other",
    bridged.agent_id === "agt_maya" &&
    sameSet(audible(live, "@caller"), ["agt_maya"]) && sameSet(audible(live, "agt_maya"), ["@caller"]),
    { talk: live.talk, caller: audible(live, "@caller"), maya: audible(live, "agt_maya") });

  // Finish the call through the screen.
  await clickRole("agent1", "section.callbar button.hangup");
  await waitState("served call ended", (state) => {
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
  const doneCall = await until("finished closed-line call", async () => {
    const fin = await finishedState();
    const call = (fin.calls ?? []).find((c) => c.id === callId);
    return call?.disposition === "Resolved" ? call : null;
  }, 15000, 120);
  check("the waiting caller's call finishes Resolved after the line closed",
    doneCall.disposition === "Resolved" && doneCall.agent_id === "agt_maya",
    { id: doneCall.id, disposition: doneCall.disposition, agent: doneCall.agent_id });

  // Put intake back to its defaults so the next run starts clean.
  const reset = await apiPost("/api/lines", {
    lineId: "q_intake",
    settings: { business_hours: null, after_hours_message: null, max_wait_seconds: null, max_waiting: null, overflow_queue_id: null },
  });
  check("intake line settings restored", reset.ok, `${reset.status}`);
  await waitState("intake line defaults", (state) => {
    const line = (state.snapshot?.queues ?? []).find((q) => q.id === "q_intake");
    return line && line.business_hours == null && line.after_hours_message == null && line.max_waiting == null;
  }, 10000, 120);

  // Sign out all four windows through the screen.
  for (const role of ["supervisor", "agent1", "agent2", "admin"]) {
    await gotoPage(role, "#work", WORK_TITLE);
    await pages[role].page.getByRole("button", { name: "Sign out", exact: true }).click();
    const signedOut = await until(`${role} sign-in screen`, async () => {
      try {
        return await pages[role].page.evaluate(() => {
          const heading = document.querySelector(".access-splash h1")?.textContent?.trim();
          const user = document.querySelector('input[name="username"]');
          const pass = document.querySelector('input[name="password"]');
          const button = Array.from(document.querySelectorAll("button"))
            .some((b) => (b.textContent || "").trim() === "Sign in");
          return heading === "Sign in" && user && pass && button
            ? { heading, text: (document.body?.innerText || "").replace(/\s+/g, " ").slice(0, 180) }
            : null;
        });
      } catch { return null; }
    }, 15000, 150);
    const stateRes = await pages[role].context.request.get(ORIGIN + "/api/state");
    check(`${role} is back at Sign in and /api/state is 401`,
      signedOut.heading === "Sign in" && stateRes.status() === 401,
      { heading: signedOut.heading, status: stateRes.status() });
  }
  // A poll in flight when the cookie clears can log the expected 401.
  for (const role of ["admin", "supervisor", "agent1", "agent2"]) {
    day.ignoreConsoleError(role, "status of 401");
  }
  await shotRole("admin", "h-signed-out", { wait: 220 });
  await pages.admin.page.setViewportSize({ width: 1440, height: 900 });

  // Audit has every sign out with the person.
  const entries = await auditEntries();
  const fresh = entries.filter((entry) => Number(entry.id) > day.auditMark);
  for (const userId of ["person_dana", "person_priya", "person_maya", "person_luis"]) {
    check(`audit records auth.logout for ${userId}`,
      fresh.some((entry) => entry.action === "auth.logout" && entry.user_id === userId),
      fresh.filter((e) => e.action === "auth.logout").map((e) => ({ user: e.user_id, action: e.action })));
  }
  for (const role of ["admin", "supervisor", "agent1", "agent2"]) {
    const res = await pages[role].context.request.get(ORIGIN + "/api/auth/me");
    check(`${role} is signed out on /api/auth/me`, res.status() === 401, res.status());
  }

  note("closed line while waiting and all four signed out", { callId, phone1, phone2 });
  expectAudit.push(
    { action: "call.answer", userId: "person_maya" },
    { action: "call.hangup", userId: "person_maya" },
    { action: "call.dispose", userId: "person_maya" },
    { action: "auth.logout", userId: "person_dana" },
    { action: "auth.logout", userId: "person_priya" },
    { action: "auth.logout", userId: "person_maya" },
    { action: "auth.logout", userId: "person_luis" },
  );
  await sleep(150);
}
