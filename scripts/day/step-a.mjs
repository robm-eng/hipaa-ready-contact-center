// Step a: a queue and limits, one call back, and "line full".
export async function run(day) {
  const {
    check, note, until, sleep, pages, inbound, waitGather, waitState,
    pressDigits, simulateHangup, snapshot, apiState, apiPost, roomStats,
    gotoPage, shotRole, setStatus, expectAudit, SERVICE,
  } = day;

  const OPEN_HOURS = { days: [0, 1, 2, 3, 4, 5, 6], open: "00:00", close: "23:59", timezone: "UTC" };
  const lineSettings = {
    business_hours: OPEN_HOURS,
    after_hours_message: "The line is closed. Press 1 to leave a callback.",
    max_wait_seconds: 600,
    max_waiting: 2,
    overflow_queue_id: null,
  };

  // Keep both agents off the phones; this step only exercises the queue.
  for (const [role, agentId] of [["agent1", "agt_maya"], ["agent2", "agt_luis"], ["supervisor", "agt_priya"]]) {
    await gotoPage(role, "#work", day.WORK_TITLE);
    await setStatus(role, agentId, "Away");
  }

  // Open both lines with a two-caller limit.
  for (const lineId of ["q_intake", "q_referral"]) {
    const saved = await apiPost("/api/lines", { lineId, settings: lineSettings });
    check(`line ${lineId} limits saved`, saved.ok && saved.status === 200, `${saved.status} ${JSON.stringify(saved.data).slice(0, 300)}`);
  }
  await waitState("line limits active", (state) => {
    const lines = state.snapshot?.queues ?? [];
    return lines.find((l) => l.id === "q_intake" && Number(l.max_waiting) === 2) &&
      lines.find((l) => l.id === "q_referral" && Number(l.max_waiting) === 2);
  });
  expectAudit.push({ action: "lines.save_settings", userId: "person_dana" });

  // Helper: dial one caller through the IVR menu.
  async function dial(phone, digit) {
    const fakeCall = inbound(phone);
    const cc = fakeCall.call_control_id;
    await waitGather(cc);
    pressDigits(cc, digit);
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
  async function roomSay(callId, clip, timeout = 8000) {
    return until(`room ${callId} says ${clip}`, async () => {
      const out = await day.safeRoomStats(callId);
      return out && Array.isArray(out.say) && out.say.includes(clip) ? out : null;
    }, timeout, 60);
  }
  async function workInfo(role) {
    return pages[role].page.evaluate(() => {
      const worklist = document.querySelector(".worklist");
      const box = (title) => Array.from(document.querySelectorAll("section.section", worklist || document))
        .find((s) => (s.querySelector("h2")?.textContent || "").trim() === title) || null;
      const waiting = box("Waiting");
      const callbacks = box("Callbacks");
      const txt = (el) => (el?.textContent || "").replace(/\s+/g, " ").trim();
      return {
        waitingCount: waiting ? txt(waiting.querySelector(".count")) : null,
        waitingItems: waiting ? waiting.querySelectorAll(".item").length : 0,
        callbackRows: callbacks ? callbacks.querySelectorAll(".item").length : 0,
        callbackText: callbacks ? txt(callbacks).slice(0, 300) : "",
      };
    });
  }

  // Four callers wait: two on each line.
  const queued = [];
  queued.push({ phone: day.CALLERS[0], lineId: "q_intake", cc: await dial(day.CALLERS[0], "1"), digit: "1" });
  queued[0].call = await waitQueued(day.CALLERS[0], "q_intake");
  queued.push({ phone: day.CALLERS[1], lineId: "q_intake", cc: await dial(day.CALLERS[1], "1"), digit: "1" });
  queued[1].call = await waitQueued(day.CALLERS[1], "q_intake");
  queued.push({ phone: day.CALLERS[2], lineId: "q_referral", cc: await dial(day.CALLERS[2], "2"), digit: "1" });
  queued[2].call = await waitQueued(day.CALLERS[2], "q_referral");
  queued.push({ phone: day.CALLERS[3], lineId: "q_referral", cc: await dial(day.CALLERS[3], "2"), digit: "1" });
  queued[3].call = await waitQueued(day.CALLERS[3], "q_referral");

  const snapFour = await snapshot();
  const waitingFour = (snapFour.calls ?? []).filter((c) => c.state === "queued");
  check("four callers waiting, two per line", waitingFour.length === 4 &&
    waitingFour.filter((c) => c.queue_id === "q_intake").length === 2 &&
    waitingFour.filter((c) => c.queue_id === "q_referral").length === 2,
  waitingFour.map((c) => ({ phone: c.caller_number, line: c.queue_id })));

  // Waiting callers hear no staff, and no staff is in their rooms.
  for (const item of queued) {
    const stats = await roomStats(item.call.id);
    check(`waiting caller ${item.phone} hears no one`,
      !(stats.talk ?? []).some((u) => /^agt_/.test(u)) &&
      !(stats.consult ?? []).some((u) => /^agt_/.test(u)) &&
      (stats.browsers ?? []).every((b) => !/^agt_/.test(b.user)),
      { talk: stats.talk, consult: stats.consult, browsers: stats.browsers?.map((b) => b.user), say: stats.say });
  }

  // Four windows show four waiting callers.
  for (const role of ["admin", "supervisor", "agent1", "agent2"]) {
    await gotoPage(role, "#work", day.WORK_TITLE);
    await day.waitUi(role, "four waiting visible", () => {
      const worklist = document.querySelector(".worklist");
      const boxes = Array.from(document.querySelectorAll("section.section", worklist || document));
      const waiting = boxes.find((s) => (s.querySelector("h2")?.textContent || "").trim() === "Waiting");
      return waiting && (waiting.textContent || "").includes("4");
    }, 12000);
    const info = await workInfo(role);
    check(`${role} window shows 4 waiting`, info.waitingCount === "4" && info.waitingItems === 4, info);
  }
  await gotoPage("agent1", "#work", day.WORK_TITLE);
  await shotRole("agent1", "a-queue-4-waiting", { wait: 220 });

  // Fifth caller reaches the full intake line: line_full + callback_offer + closing, then ends.
  const fullPhone = day.CALLERS[4];
  const fullCc = await dial(fullPhone, "1");
  const fullCall = await waitState("full intake call recorded", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.caller_number === fullPhone);
    return call || null;
  }, 15000, 80);
  const fullStats = await roomSay(fullCall.id, "line_full");
  check("full line says line_full then offer then closing",
    JSON.stringify(fullStats.say) === JSON.stringify(["line_full", "callback_offer", "closing"]),
    fullStats.say);
  await until("full-line call ended", async () => {
    const snap = await snapshot();
    const call = (snap.calls ?? []).find((c) => c.id === fullCall.id);
    return !call || call.state === "ended";
  }, 12000, 120);
  const snapAfterFull = await snapshot();
  check("full line created no callback and kept the four waiting",
    !(snapAfterFull.callbacks ?? []).some((c) => c.phone === fullPhone) &&
    (snapAfterFull.calls ?? []).filter((c) => c.state === "queued").length === 4,
    { callbacks: snapAfterFull.callbacks?.map((c) => c.phone), waiting: (snapAfterFull.calls ?? []).filter((c) => c.state === "queued").length });

  // Sixth caller reaches the full referral line too; it ends the same way.
  const fullPhone2 = day.CALLERS[5];
  await dial(fullPhone2, "2");
  const fullCall2 = await waitState("full referral call recorded", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.caller_number === fullPhone2);
    return call || null;
  }, 15000, 80);
  const fullStats2 = await roomSay(fullCall2.id, "line_full");
  check("second full line says line_full then offer then closing",
    JSON.stringify(fullStats2.say) === JSON.stringify(["line_full", "callback_offer", "closing"]),
    fullStats2.say);
  await until("second full-line call ended", async () => {
    const snap = await snapshot();
    const call = (snap.calls ?? []).find((c) => c.id === fullCall2.id);
    return !call || call.state === "ended";
  }, 12000, 120);

  // One waiting caller asks for a call back by pressing 1 again.
  const cbItem = queued[0];
  pressDigits(cbItem.cc, "1");
  const callback = await waitState("callback pending", (state) => {
    const cb = (state.snapshot?.callbacks ?? []).find((c) => c.phone === cbItem.phone && c.status === "pending");
    return cb || null;
  }, 15000, 100);
  const confirmStats = await until("callback confirm clip", async () => {
    const out = await day.safeRoomStats(cbItem.call.id);
    return out && Array.isArray(out.say) && out.say.includes("callback_confirm") ? out : null;
  }, 10000, 60);
  check("callback confirm clip sent", confirmStats.say.includes("callback_confirm"), confirmStats.say);
  await until("callback caller left queue", async () => {
    const snap = await snapshot();
    return !(snap.calls ?? []).some((c) => c.id === cbItem.call.id);
  }, 12000, 120);

  // All four windows show the callback and three waiting.
  for (const role of ["admin", "supervisor", "agent1", "agent2"]) {
    await gotoPage(role, "#work", day.WORK_TITLE);
    await day.waitUi(role, "callback row and 3 waiting", () => {
      const worklist = document.querySelector(".worklist");
      const boxes = Array.from(document.querySelectorAll("section.section", worklist || document));
      const box = (title) => boxes.find((s) => (s.querySelector("h2")?.textContent || "").trim() === title);
      const waiting = box("Waiting");
      const callbacks = box("Callbacks");
      return waiting && (waiting.textContent || "").includes("3") && callbacks && callbacks.querySelectorAll(".item").length === 1;
    }, 12000);
    const info = await workInfo(role);
    check(`${role} window shows callback and 3 waiting`, info.callbackRows === 1 && info.waitingCount === "3", info);
  }
  note("callback created", { id: callback.id, phone: callback.phone, line: callback.queue_id ?? callback.line_id });
  await gotoPage("agent2", "#work", day.WORK_TITLE);
  await shotRole("agent2", "a-callback-and-waiting", { wait: 220 });

  // The setup screen shows the saved limits.
  await gotoPage("admin", "#setup", "Setup · Contact Center");
  await day.waitUi("admin", "line limit forms", () => document.querySelectorAll("section.lines-limits").length >= 3, 15000);
  const setupText = await day.pageText("admin");
  const setupLimits = await pages.admin.page.evaluate(() => {
    const forms = Array.from(document.querySelectorAll("section.lines-limits"));
    return forms.map((form) => {
      const inputs = Array.from(form.querySelectorAll("input"));
      return {
        text: (form.textContent || "").replace(/\s+/g, " ").trim().slice(0, 160),
        values: inputs.map((input) => input.value),
      };
    });
  });
  const savedForm = setupLimits.find((form) =>
    form.values.includes("The line is closed. Press 1 to leave a callback.") && form.values.includes("2"));
  check("setup shows saved line limits",
    /Most callers allowed to wait/i.test(setupText) && Boolean(savedForm),
    { savedForm: savedForm ?? null, forms: setupLimits.length });
  await shotRole("admin", "a-line-limits", { scrollSelector: "section.lines-limits", wait: 220 });

  // Cleanup: hang up remaining queued callers, close callback, restore lines.
  for (const item of queued.slice(1)) simulateHangup(item.cc, "normal_clearing");
  await until("waiting callers cleared", async () => {
    const snap = await snapshot();
    return (snap.calls ?? []).every((c) => c.state === "ended");
  }, 15000, 120);
  const closed = await apiPost("/api/callbacks", { action: "close", callbackId: callback.id, reason: "closed" }, "supervisor");
  check("callback closed for cleanup", closed.ok, `${closed.status} ${JSON.stringify(closed.data).slice(0, 200)}`);
  expectAudit.push({ action: "callback.close", userId: "person_priya" });
  for (const lineId of ["q_intake", "q_referral"]) {
    const reset = await apiPost("/api/lines", {
      lineId,
      settings: { business_hours: null, after_hours_message: null, max_waiting: null, max_wait_seconds: null, overflow_queue_id: null },
    });
    check(`line ${lineId} restored`, reset.ok, `${reset.status}`);
  }
  await waitState("line settings cleared", (state) => {
    const lines = state.snapshot?.queues ?? [];
    return ["q_intake", "q_referral"].every((id) => {
      const l = lines.find((x) => x.id === id);
      return l && l.max_waiting == null && l.business_hours == null && l.after_hours_message == null;
    });
  }, 10000, 120);
  await sleep(150);
}
