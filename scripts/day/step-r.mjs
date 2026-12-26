// Step r: the release day with sign-in on, transfers off, busy lines off,
// against a production build of the standalone server and a database that
// came through the changeover from an old live-like version.
// It covers first admin, adding staff, menu keys 1-4, waiting music, answer,
// hold, mute, keypad, hang up, notes/result, callback from key 4, closed line,
// reload in a call, second tab, lock/unlock, password reset, removal in a
// call, outgoing call with the dial box and History, with light/dark pictures
// at 1440 and 375 for every screen.
import { DatabaseSync } from "node:sqlite";

const WORK_TITLE = "My work · Contact Center";
const SETUP_TITLE = "Setup · Contact Center";
const HISTORY_TITLE = "History · Contact Center";
const SUPERVISOR_TITLE = "Supervisor · Contact Center";
const PRIVACY_TITLE = "Privacy · Contact Center";
const OUT_DEST = "+12028675388";
const OUT_TYPED = "2028675388";

const sameSet = (a, b) => {
  const x = [...new Set(a ?? [])].sort();
  const y = [...new Set(b ?? [])].sort();
  return x.length === y.length && x.every((v, i) => v === y[i]);
};

export async function run(day) {
  const {
    check, note, until, sleep, pages, ORIGIN, PEOPLE, DB_PATH, results, SETUP_PASSWORD,
    SERVICE, CALLERS, OUTSIDE, fake,
    inbound, pressDigits, simulateAnswer, simulateHangup,
    waitGather, waitState, snapshot, apiGet, apiPost, apiState,
    roomStats, safeRoomStats, pageText, waitUi, waitIdle, clickRole, gotoPage,
    startPhone, shotBoth, finishedState, auditEntries,
  } = day;

  // ---- helpers ----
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
    await day.setStatus(role, agentId, status);
  }
  async function shot(role, name, opts = {}) {
    const { page: pageOpt, ...rest } = opts;
    await day.shotBoth(role, name, { ...rest, ...(pageOpt ? { page: pageOpt } : {}) });
  }
  async function voiceRoomReady(callId) {
    return waitRelay(`relay room ready ${callId}`, callId, (s) =>
      s.telnyxConnected === true || s.telnyxReady === true || (s.browsers ?? []).length > 0,
    15000).catch(() => null);
  }

  // ===== Phase 0: changeover database, first admin, adding staff =====
  const { page: adminPage } = pages.admin;
  await adminPage.goto(ORIGIN + "/", { waitUntil: "domcontentloaded" });
  await until("first admin screen", async () => adminPage.evaluate(() => Boolean(
    document.querySelector('input[name="setup_password"]') ||
    Array.from(document.querySelectorAll("button")).some((b) => /Set up the first admin/i.test(b.textContent || "")),
  )), 30000, 150);

  // The old database still has its old users row from before the changeover.
  const db = new DatabaseSync(DB_PATH);
  let oldUsers = 0;
  let oldFixtures = null;
  try {
    oldUsers = db.prepare("select count(*) as n from users").get().n;
    oldFixtures = db.prepare("select id, username from users").all().map((r) => ({ id: r.id, username: r.username }));
  } catch {}
  db.close();
  check("old users preserved by changeover", oldUsers >= 1 && oldFixtures.some((u) => u.username === "owner.fixture"),
    `old users=${oldUsers} ${JSON.stringify(oldFixtures)}`);
  check("changeover left center records ready", Boolean(day.results?.oldDb?.records || results.oldDb?.records),
    JSON.stringify(day.results?.oldDb || results.oldDb));

  await shot("admin", "r-first-admin", { wait: 250 });

  const setupOpen = await adminPage.locator('input[name="setup_password"]').count();
  if (!setupOpen) {
    await adminPage.getByRole("button", { name: "Set up the first admin" }).click();
    await adminPage.locator('input[name="setup_password"]').waitFor({ state: "visible", timeout: 15000 });
  }

  await adminPage.fill('input[name="setup_password"]', SETUP_PASSWORD);
  await adminPage.fill('input[name="username"]', PEOPLE.admin.username);
  await adminPage.fill('input[name="display_name"]', PEOPLE.admin.display_name);
  await adminPage.fill('input[name="password"]', PEOPLE.admin.password);
  await adminPage.getByRole("button", { name: "Create first admin" }).click();
  await until("admin workspace loaded", async () => adminPage.evaluate(() =>
    Boolean(document.querySelector(".cc[data-theme]") && document.querySelector(".sheet") && document.title.includes("Contact Center"))
  ), 30000, 150);
  check("first admin through shared password", true, await adminPage.title());

  const st0 = await apiState();
  check("release switches are off in the running site",
    st0.transfersEnabled === false && st0.busyLinesEnabled === false,
    { transfers: st0.transfersEnabled, busyLines: st0.busyLinesEnabled, mode: st0.mode,
      keys: Object.keys(st0 || {}).slice(0, 20), reload: st0?.reload, pageVersion: st0?.pageVersion });

  // ---- Add three staff through Setup -> People ----
  await gotoPage("admin", "#setup", SETUP_TITLE);
  await adminPage.locator("section.access-people").waitFor({ state: "visible", timeout: 15000 });
  await until("people panel loaded", async () => adminPage.evaluate(() =>
    Boolean(document.querySelector("section.access-people table, section.access-people .access-load-error"))
  ), 15000, 120);

  // Setup shows no line-limit forms when busy lines are off.
  const setupInfo = await adminPage.evaluate(() => {
    const txt = (document.body?.innerText || "").replace(/\s+/g, " ");
    return {
      limits: document.querySelectorAll("section.lines-limits").length,
      hasLongestWait: /Longest wait, minutes/i.test(txt),
      hasMostWaiters: /Most callers allowed to wait/i.test(txt),
      hasDays: /Days/i.test(txt),
      addButton: Boolean(Array.from(document.querySelectorAll("button")).find((b) => /^Add person$/i.test((b.textContent || "").trim()))),
      deadButtons: Array.from(document.querySelectorAll("button")).filter((b) => b.offsetParent !== null && b.disabled && !/Call/i.test(b.textContent || "")).map((b) => (b.textContent || "").trim().slice(0, 40)),
    };
  });
  check("Setup shows no line limits when busy lines are off",
    setupInfo.limits === 0 && !setupInfo.hasLongestWait && !setupInfo.hasMostWaiters,
    setupInfo);
  check("Setup Add person control is live", setupInfo.addButton === true, setupInfo);

  const tempPasswords = {};
  async function addPerson({ display_name, username, role, profile, takesCalls = false, snapName = null }) {
    await gotoPage("admin", "#setup", SETUP_TITLE);
    await adminPage.locator("section.access-people").waitFor({ state: "visible", timeout: 15000 });
    await adminPage.getByRole("button", { name: "Add person", exact: true }).click();
    const form = adminPage.locator('form[aria-label="Add person"]');
    await form.waitFor({ state: "visible", timeout: 10000 });
    await form.locator('input[name="display_name"]').fill(display_name);
    await form.locator('input[name="username"]').fill(username);
    await form.locator('select[name="role"]').selectOption(role);
    if (takesCalls) {
      const box = form.locator('label.check', { hasText: "Also takes calls" }).locator('input[type="checkbox"]');
      if (!(await box.isChecked())) await box.check();
    }
    if (profile) {
      const sel = form.locator('label', { hasText: "Staff profile" }).locator("select").first();
      await sel.waitFor({ state: "visible", timeout: 8000 });
      await sel.selectOption(profile);
      await until(`profile ${profile} selects lines`, async () =>
        (await form.locator('fieldset.access-lines input[type="checkbox"]:checked').count()) > 0, 6000, 100);
    }
    if (snapName) await shot("admin", snapName, { wait: 200 });
    await form.getByRole("button", { name: "Save person" }).click();
    const tempCard = adminPage.locator("section.access-temp");
    await tempCard.waitFor({ state: "visible", timeout: 15000 });
    const temp = ((await tempCard.locator(".access-temp-password").textContent()) || "").trim();
    check(`${display_name} added with one-time password`, temp.length >= 8, `${temp.length} chars`);
    return temp;
  }

  tempPasswords.supervisor = await addPerson({
    display_name: PEOPLE.supervisor.display_name, username: PEOPLE.supervisor.username,
    role: "supervisor", profile: "agt_priya", takesCalls: true, snapName: "r-add-person",
  });
  await shot("admin", "r-people-temp", { scrollSelector: "section.access-temp", wait: 200 });
  tempPasswords.agent1 = await addPerson({
    display_name: PEOPLE.agent1.display_name, username: PEOPLE.agent1.username,
    role: "agent", profile: "agt_maya",
  });
  tempPasswords.agent2 = await addPerson({
    display_name: PEOPLE.agent2.display_name, username: PEOPLE.agent2.username,
    role: "agent", profile: "agt_luis",
  });

  // ---- Sign in each staff member through the screen, changing the password ----
  // The sign-in screen picture is taken before the first staff sign in.
  {
    const { page } = pages.agent1;
    await page.goto(ORIGIN + "/", { waitUntil: "domcontentloaded" });
    await page.waitForSelector('input[name="username"]', { timeout: 30000 });
    await until("sign-in screen hydrated", async () => page.evaluate(() => {
      const form = document.querySelector("form");
      return Boolean(form && Object.keys(form).some((k) => k.startsWith("__reactProps$")));
    }), 15000, 120);
    await shot("agent1", "r-sign-in", { wait: 200 });
  }
  for (const role of ["supervisor", "agent1", "agent2"]) {
    const opts = role === "agent1" ? {
      beforeChangePassword: async () => { await shot("agent1", "r-change-password", { wait: 200 }); },
    } : {};
    await day.signInAgain(role, tempPasswords[role], opts);
    const res = await pages[role].context.request.get(ORIGIN + "/api/auth/me");
    const me = await res.json().catch(() => null);
    check(`${role} signed in as ${PEOPLE[role].username} after changing password`,
      res.status() === 200 && me?.person?.username === PEOPLE[role].username,
      `${res.status()} ${JSON.stringify(me?.person || me).slice(0, 180)}`);
  }

  // Bring supervisor and both agents onto the browser phone, all Away for now.
  for (const role of ["supervisor", "agent1", "agent2"]) await waitPhoneReady(role);
  await setStatusSafe("supervisor", "agt_priya", "Away");
  await setStatusSafe("agent1", "agt_maya", "Away");
  await setStatusSafe("agent2", "agt_luis", "Away");

  // Idle My work screen, no Transfer button anywhere.
  await gotoPage("agent1", "#work", WORK_TITLE);
  const noTransfer = await pages.agent1.page.evaluate(() =>
    Array.from(document.querySelectorAll("button")).filter((b) => /^Transfer$/i.test((b.textContent || "").trim())).length
  );
  check("My work has no Transfer button", noTransfer === 0, { count: noTransfer });
  await shot("agent1", "r-work-idle", { wait: 220 });

  for (const role of ["admin", "supervisor", "agent2"]) {
    await gotoPage(role, "#work", WORK_TITLE);
    const n = await pages[role].page.evaluate(() =>
      Array.from(document.querySelectorAll("button")).filter((b) => /^Transfer$/i.test((b.textContent || "").trim())).length
    );
    check(`${role} My work has no Transfer button`, n === 0, n);
  }

  await gotoPage("admin", "#setup", SETUP_TITLE);
  await adminPage.locator("section.access-people").waitFor({ state: "visible", timeout: 10000 });
  await shot("admin", "r-setup-release", { wait: 220 });

  // Supervisor and Privacy pages open and are not dead.
  await gotoPage("admin", "#operations", SUPERVISOR_TITLE);
  await waitText("admin", "supervisor page loads", /Staff status|Queue monitor|Call history|Maya Chen/i);
  await shot("admin", "r-supervisor", { wait: 200 });
  await gotoPage("admin", "#privacy", PRIVACY_TITLE);
  await waitText("admin", "privacy page loads", /Voice and media|Data protection|Browser call audio/i);
  await shot("admin", "r-privacy", { wait: 200 });

  // ===== Phase 1: menu keys 1-4, waiting with hold music =====
  for (const role of ["agent1", "agent2", "supervisor"]) await gotoPage(role, "#work", WORK_TITLE);

  async function dial(phone, digit) {
    const fakeCall = inbound(phone);
    const cc = fakeCall.call_control_id;
    await waitGather(cc);
    await pressDigits(cc, digit);
    return cc;
  }
  async function waitQueued(phone, lineId, timeout = 15000) {
    return waitState(`queued ${phone} on ${lineId}`, (state) => {
      const call = (state.snapshot?.calls ?? []).find((c) => c.caller_number === phone && c.state === "queued" && c.queue_id === lineId);
      return call || null;
    }, timeout, 100);
  }

  const waiters = [];
  waiters.push({ phone: CALLERS[0], lineId: "q_intake", digit: "1", cc: await dial(CALLERS[0], "1") });
  waiters[0].call = await waitQueued(CALLERS[0], "q_intake");
  waiters.push({ phone: CALLERS[1], lineId: "q_referral", digit: "2", cc: await dial(CALLERS[1], "2") });
  waiters[1].call = await waitQueued(CALLERS[1], "q_referral");
  waiters.push({ phone: CALLERS[2], lineId: "q_triage", digit: "3", cc: await dial(CALLERS[2], "3") });
  waiters[2].call = await waitQueued(CALLERS[2], "q_triage");
  for (const w of waiters) {
    check(`menu key ${w.digit} routes to ${w.lineId}`, w.call.queue_id === w.lineId && w.call.state === "queued",
      { phone: w.phone, line: w.call.queue_id, state: w.call.state });
  }

  // Waiting with hold music: the relay sends waiting frames to the caller.
  const music = await until("caller hears waiting music", async () => {
    const stats = await safeRoomStats(waiters[0].call.id);
    const frames = stats?.stats?.waitingFramesSent ?? stats?.stats?.holdFramesSent ?? 0;
    return frames > 0 ? { frames, stats: stats?.stats } : null;
  }, 20000, 150).catch(() => null);
  check("waiting caller hears hold music", Boolean(music && music.frames > 0), music);

  // Key 4: callback request from the phone menu, call ends and callback is pending.
  const cbPhone = CALLERS[3];
  const cbCc = await dial(cbPhone, "4");
  const key4 = await waitState("key 4 callback recorded", (state) => {
    const cb = (state.snapshot?.callbacks ?? []).find((c) => c.phone === cbPhone && c.status === "pending");
    const call = (state.snapshot?.calls ?? []).find((c) => c.caller_number === cbPhone);
    return cb && call && (call.state === "ended" || !call) ? { cb, call } : (cb ? { cb, call: call ?? null } : null);
  }, 15000, 100);
  check("menu key 4 records a pending callback from the caller",
    Boolean(key4.cb) && key4.cb.status === "pending", key4.cb);
  check("menu key 4 call ended as Callback requested",
    !key4.call || key4.call.state === "ended" ? (key4.call?.disposition === "Callback requested" || key4.call == null) : false,
    key4.call ? { state: key4.call.state, disposition: key4.call.disposition } : null);
  await until("key 4 caller left", async () => {
    const snap = await snapshot();
    return !(snap.calls ?? []).some((c) => c.caller_number === cbPhone && c.state !== "ended");
  }, 12000, 120);

  await gotoPage("agent1", "#work", WORK_TITLE);
  const queueText = await until("agent window shows waiting callers and key 4 callback", async () => {
    const t = await pageText("agent1");
    return /Waiting\s+[1-9]/.test(t) && /Callbacks/i.test(t) && /Callback requested from phone menu/.test(t) ? t : null;
  }, 15000, 200).catch(async () => pageText("agent1"));
  check("agent window shows waiting callers and the key 4 callback",
    /Waiting\s+[1-9]/.test(queueText) && /Callbacks/i.test(queueText) && /Callback requested from phone menu/.test(queueText),
    queueText.slice(0, 360));
  await shot("agent1", "r-work-queue", { wait: 220 });

  // The old changeover pending callback is due immediately with busy lines off
  // (no line-hours or ordering gate), and the Call back button is live.
  const cbRow = await pages.agent1.page.evaluate(() => {
    const worklist = document.querySelector(".worklist");
    const box = Array.from(document.querySelectorAll("section.section", worklist || document))
      .find((s) => (s.querySelector("h2")?.textContent || "").trim() === "Callbacks");
    if (!box) return null;
    return {
      text: (box.innerText || "").replace(/\s+/g, " "),
      callBack: Array.from(box.querySelectorAll("button")).find((b) => /Call back/i.test(b.textContent || ""))?.textContent || null,
      disabled: Array.from(box.querySelectorAll("button")).filter((b) => /Call back/i.test(b.textContent || "") && b.disabled).length,
    };
  });
  check("old changeover callback is due with a live Call back button",
    Boolean(cbRow && cbRow.callBack && cbRow.disabled === 0) && !/Try again at/i.test(cbRow.text),
    cbRow);
  // Close the old fixture callback so the key 4 callback is the one offered.
  const closeOld = await apiPost("/api/callbacks", { action: "close", callbackId: "cb_fixture_1", reason: "closed" }, "supervisor");
  check("old changeover callback closed", closeOld.ok, `${closeOld.status}`);

  // ===== Phase 2: closed line (after-hours greeting) while busy lines are off =====
  const closedDay = new Date().getUTCDay();
  const closedDays = [0, 1, 2, 3, 4, 5, 6].filter((d) => d !== closedDay);
  const closedMsg = "Our office is closed. Press 1 to leave a message.";
  const closedSaved = await apiPost("/api/lines", {
    lineId: "q_intake",
    settings: {
      business_hours: { days: closedDays, open: "00:00", close: "23:59", timezone: "UTC" },
      after_hours_message: closedMsg,
    },
  }, "admin");
  check("closed line hours saved while line limits stay hidden", closedSaved.ok, `${closedSaved.status} ${JSON.stringify(closedSaved.data).slice(0, 140)}`);
  await until("intake line closed now", async () => {
    const q = (await snapshot()).queues?.find((l) => l.id === "q_intake");
    return q && q.business_hours && q.business_hours.days?.length === 6 && q.after_hours_message === closedMsg;
  }, 10000, 100);
  const closedPhone = CALLERS[4];
  const closedFake = inbound(closedPhone);
  const closedCc = closedFake.call_control_id;
  await waitGather(closedCc);
  const closedGather = fake.calls.get(closedCc)?.gather?.payload || "";
  const closedState = await waitState("after-hours call marked", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.caller_number === closedPhone);
    return call ? call : null;
  }, 10000, 100);
  check("closed line greets the caller with the after-hours message",
    closedGather.includes(closedMsg) || closedState.after_hours === true,
    { after_hours: closedState.after_hours ?? null, prompt: String(closedGather).slice(0, 160) });
  await pressDigits(closedCc, "1");
  await waitQueued(closedPhone, "q_intake");
  check("closed line still lets the caller leave a message in the queue", true);
  simulateHangup(closedCc, "normal_clearing");
  await until("closed line caller ended", async () => {
    const snap = await snapshot();
    return !(snap.calls ?? []).some((c) => c.caller_number === closedPhone && c.state !== "ended");
  }, 12000, 120);
  const reopened = await apiPost("/api/lines", {
    lineId: "q_intake", settings: { business_hours: null, after_hours_message: null },
  }, "admin");
  check("intake line hours restored", reopened.ok, `${reopened.status}`);
  await gotoPage("admin", "#setup", SETUP_TITLE);
  check("Setup still shows no line limits after closing a line",
    (await adminPage.locator("section.lines-limits").count()) === 0);
  await waitState("line open again", (state) => {
    const q = state.snapshot?.queues?.find((l) => l.id === "q_intake");
    return q && (q.business_hours == null || !q.business_hours.days);
  }, 8000, 100);

  // ===== Phase 3: answer, hold, mute, keypad, hang up, notes and result =====
  // Leave only the first intake waiter; hang up the other two waiters.
  for (const w of [waiters[1], waiters[2]]) simulateHangup(w.cc, "normal_clearing");
  await until("extra waiters cleared", async () => {
    const snap = await snapshot();
    return (snap.calls ?? []).filter((c) => [CALLERS[1], CALLERS[2]].includes(c.caller_number) && c.state !== "ended").length === 0;
  }, 12000, 120);

  // Hang up the extra callers if the fake still holds any open leg.
  const intakeCallId = waiters[0].call.id;
  await gotoPage("agent1", "#work", WORK_TITLE);
  await pages.agent1.page.selectOption('select[aria-label="Availability"]', "Available");
  const offered = await waitState("call offered to Maya", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === intakeCallId);
    return call && call.state === "agent_ringing" && call.offered_agent_id === "agt_maya" ? call : null;
  }, 15000, 100);
  check("intake caller is offered to Maya only", offered.offered_agent_id === "agt_maya", offered.offered_agent_id);
  await waitUi("agent1", "answer button visible", () => Boolean(document.querySelector("section.callbar button.answer")), 12000);
  await shot("agent1", "r-incoming", { wait: 220 });
  await clickRole("agent1", "section.callbar button.answer");
  const bridged = await waitState("Maya bridged", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === intakeCallId);
    return call && call.state === "bridged" && call.agent_id === "agt_maya" && call.connected_at ? call : null;
  }, 20000, 120);
  check("Maya owns the bridged call", bridged.agent_id === "agt_maya" && bridged.queue_id === "q_intake",
    { id: bridged.id, state: bridged.state, agent: bridged.agent_id });

  const liveStats = await waitRelay("relay caller hears Maya", intakeCallId, (stats) =>
    stats.hold === false && sameSet(stats.talk, ["agt_maya"]) && (stats.browsers ?? []).some((b) => b.user === "agt_maya" && b.socket != null),
  );
  check("caller hears Maya only", sameSet(liveStats.talk, ["agt_maya"]) && liveStats.hold === false,
    { talk: liveStats.talk, hold: liveStats.hold, browsers: liveStats.browsers?.map((b) => b.user) });

  await waitText("agent1", "connected text", /Connected/i);
  const liveText = await pageText("agent1");
  check("live call screen has no Transfer button and has live controls",
    !/\bTransfer\b/.test(liveText) && /Hold/.test(liveText) && /Mute/.test(liveText) && /Keypad/.test(liveText) && /Hang up/.test(liveText),
    liveText.slice(0, 320));
  const transferBtnCount = await pages.agent1.page.locator('section.callbar button', { hasText: "Transfer" }).count();
  check("live call bar shows no Transfer button", transferBtnCount === 0, transferBtnCount);
  const refusedTransfer = await apiPost(`/api/calls/${intakeCallId}`, { action: "start", kind: "agent", target: "agt_luis" }, "agent1");
  check("transfer request is refused when transfers are off", !refusedTransfer.ok, `${refusedTransfer.status} ${JSON.stringify(refusedTransfer.data).slice(0, 160)}`);

  await shot("agent1", "r-call-live", { wait: 220 });

  // Hold and resume.
  await clickRole("agent1", 'section.callbar button:has-text("Hold")');
  await waitState("call held", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === intakeCallId);
    return call && call.held === true ? call : null;
  }, 10000, 100);
  await waitRelay("relay hold", intakeCallId, (stats) => stats.hold === true && sameSet(stats.talk, []));
  check("Hold puts the caller on hold and shows Resume",
      /Resume/.test(await pageText("agent1")));
  await shot("agent1", "r-hold", { wait: 200 });
  await clickRole("agent1", 'section.callbar button:has-text("Resume")');
  await waitState("call resumed", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === intakeCallId);
    return call && call.held === false ? call : null;
  }, 10000, 100);
  await waitRelay("relay resumed", intakeCallId, (stats) => stats.hold === false && sameSet(stats.talk, ["agt_maya"]));
  check("Resume returns the caller to Maya", true);

  // Mute and unmute (softphone mode: the browser phone holds the mute state).
  await clickRole("agent1", 'section.callbar button:has-text("Mute")');
  await waitUi("agent1", "Mute shows Unmute pressed", () => {
    const btn = Array.from(document.querySelectorAll("section.callbar button"))
      .find((b) => /^Unmute$/i.test((b.textContent || "").trim()));
    return Boolean(btn && btn.getAttribute("aria-pressed") === "true");
  }, 8000);
  check("Mute marks the call muted and shows Unmute", /Unmute/.test(await pageText("agent1")));
  await clickRole("agent1", 'section.callbar button:has-text("Unmute")');
  await waitUi("agent1", "Unmute shows Mute unpressed", () => {
    const btn = Array.from(document.querySelectorAll("section.callbar button"))
      .find((b) => /^Mute$/i.test((b.textContent || "").trim()));
    return Boolean(btn && btn.getAttribute("aria-pressed") === "false");
  }, 8000);
  check("Unmute returns the call to live", !/Unmute/.test(await pageText("agent1")));

  // Keypad: open and press 3; the DTMF goes out.
  const dtmfBefore = fake.commands.filter((c) => c.type === "send_dtmf").length;
  await clickRole("agent1", 'section.callbar button:has-text("Keypad")');
  const tones = pages.agent1.page.locator('[aria-label="Keypad tones"]');
  await tones.waitFor({ state: "visible", timeout: 8000 });
  await tones.locator("button", { hasText: /^3$/ }).first().click();
  await until("DTMF 3 sent to the fake", async () =>
    fake.commands.filter((c) => c.type === "send_dtmf").length > dtmfBefore, 10000, 100);
  const dtmf = fake.commands.filter((c) => c.type === "send_dtmf").pop();
  check("Keypad sends DTMF 3", Boolean(dtmf) && String(dtmf.body?.digits ?? "") === "3",
    { digits: dtmf?.body?.digits ?? null });
  await shot("agent1", "r-keypad", { wait: 220 });
  await clickRole("agent1", 'section.callbar button:has-text("Keypad")');

  // Caller hangs up (or Maya hangs up) and wrap-up notes + result are saved.
  await clickRole("agent1", "section.callbar button.hangup");
  const ended = await waitState("call ended", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === intakeCallId);
    return call && call.state === "ended" && call.ended_at ? call : null;
  }, 15000, 100);
  check("Hang up ends the call into wrap-up", ended.state === "ended" && !ended.disposition, { state: ended.state });
  await waitText("agent1", "wrap-up visible", /Finish wrap-up/i);
  const wrapText = await pageText("agent1");
  check("wrap-up shows notes and outcomes", /Notes/i.test(wrapText) && /Outcome/i.test(wrapText) && /Finish wrap-up/i.test(wrapText), wrapText.slice(0, 320));
  await shot("agent1", "r-wrapup", { wait: 220 });
  const note1 = "Fictional caller asked about a billing question. Notes saved for History.";
  await pages.agent1.page.locator("form.notes textarea").fill(note1).catch(async () => {
    await pages.agent1.page.locator("form.notes input[type=text], form.notes textarea").first().fill(note1);
  });
  await pages.agent1.page.locator("form.notes label.pick", { hasText: "Resolved" }).first().click();
  await clickRole("agent1", "form.notes button.primary");
  await waitState("Maya outcome saved", (state) => {
    const live = (state.snapshot?.calls ?? []).some((c) => c.id === intakeCallId);
    const agent = state.snapshot?.agents?.find((a) => a.id === "agt_maya");
    return !live && agent?.status === "Available" ? state : null;
  }, 15000, 120);
  const saved1 = await until("first call saved in History", async () => {
    const fin = await finishedState();
    const row = (fin.calls ?? []).find((c) => c.id === intakeCallId);
    return row && row.disposition === "Resolved" ? row : null;
  }, 15000, 150);
  check("notes and Resolved result saved for the first call",
    saved1.disposition === "Resolved" && String(saved1.wrap_notes ?? "").includes("Fictional caller"),
    { disposition: saved1.disposition, notes: String(saved1.wrap_notes ?? "").slice(0, 80) });
  await waitIdle("agent1", "idle after wrap-up");

  // History screen shows the finished call with Maya, Resolved and the note.
  await gotoPage("admin", "#history", HISTORY_TITLE);
  await until("history row for first call", async () => {
    const fin = await finishedState();
    const row = (fin.calls ?? []).find((c) => c.id === intakeCallId);
    return row && row.disposition === "Resolved" && row.agent_id === "agt_maya" ? row : null;
  }, 15000, 150);
  const historyText = await waitText("admin", "history shows first call", /Resolved/i);
  check("History shows the first call with Resolved", /Resolved/.test(historyText));
  await shot("admin", "r-history", { wait: 220 });

  // ===== Phase 4: callback from key 4 claimed from the list and completed =====
  await gotoPage("agent1", "#work", WORK_TITLE);
  const cbSection = pages.agent1.page.locator("section.section")
    .filter({ has: pages.agent1.page.locator("h2", { hasText: /^Callbacks$/ }) });
  const cbItem = cbSection.locator(".item", { hasText: "Callback requested from phone menu" }).first();
  await cbItem.waitFor({ state: "visible", timeout: 15000 });
  const cbCallBtn = cbItem.locator("button", { hasText: /^Call back$/ }).first();
  await cbCallBtn.waitFor({ state: "visible", timeout: 8000 });
  const cbDueState = { disabled: await cbCallBtn.isDisabled() };
  check("key 4 callback is due and callable",
    cbDueState.disabled === false && !/Try again at|Not due yet/.test(await cbItem.innerText()), cbDueState);
  await shot("agent1", "r-callback-due", { wait: 220 });
  await cbCallBtn.click();
  const calling = await waitState("callback calling", (state) => {
    const cb = (state.snapshot?.callbacks ?? []).find((c) => c.id === key4.cb.id);
    const call = (state.snapshot?.calls ?? []).find((c) => c.callback_id === key4.cb.id || c.id === cb?.call_id);
    return cb && cb.status === "calling" && call ? { cb, call } : null;
  }, 15000, 100);
  const cbFake = await day.waitFake("callback dial to caller", (c) =>
    c.direction === "outgoing" && c.to === cbPhone && c.call_control_id !== calling.call.id, 15000).catch(async () => {
      return [...fake.calls.values()].find((c) => c.direction === "outgoing" && c.to === cbPhone);
    });
  const cbCustomer = [...fake.calls.values()].find((c) => c.direction === "outgoing" && c.to === cbPhone);
  check("callback dials the caller's number", Boolean(cbCustomer), cbFake ? cbFake.call_control_id : null);
  simulateAnswer(cbCustomer.call_control_id);
  const cbBridged = await waitState("callback bridged", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === calling.call.id);
    return call && call.state === "bridged" && call.agent_id === "agt_maya" ? call : null;
  }, 20000, 120);
  check("callback connects to Maya", cbBridged.agent_id === "agt_maya");
  const cbRelay = await waitRelay("callback relay talk Maya", cbBridged.id, (stats) =>
    stats.hold === false && sameSet(stats.talk, ["agt_maya"]));
  check("callback caller hears Maya", sameSet(cbRelay.talk, ["agt_maya"]), cbRelay.talk);
  await shot("agent1", "r-callback-connected", { wait: 220 });
  await clickRole("agent1", "section.callbar button.hangup");
  await waitState("callback call ended", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === cbBridged.id);
    return call && call.state === "ended" ? call : null;
  }, 15000, 100);
  await waitText("agent1", "callback wrap-up", /Finish wrap-up/i);
  await pages.agent1.page.locator("form.notes textarea").fill("Fictional callback completed.").catch(async () => {});
  await pages.agent1.page.locator("form.notes label.pick", { hasText: "Resolved" }).first().click();
  await clickRole("agent1", "form.notes button.primary");
  const cbDone = await until("callback completed", async () => {
    const fin = await finishedState();
    const cb = (fin.callbacks ?? []).find((c) => c.id === key4.cb.id);
    return cb && cb.status === "completed" && cb.disposition === "Resolved" ? cb : null;
  }, 15000, 150);
  check("key 4 callback completed with Resolved", cbDone.status === "completed" && cbDone.disposition === "Resolved", cbDone);
  await waitIdle("agent1", "idle after callback");

  // ===== Phase 5: outgoing call with the new dial box =====
  await gotoPage("agent1", "#work", WORK_TITLE);
  await day.setStatus("agent1", "agt_maya", "Away");
  await gotoPage("agent2", "#work", WORK_TITLE);
  await day.setStatus("agent2", "agt_luis", "Available");
  const dialInput = pages.agent2.page.locator('input[aria-label="Phone number or contact"]');
  await dialInput.waitFor({ state: "visible", timeout: 10000 });
  await dialInput.fill(OUT_TYPED);
  await sleep(180);
  const dialState = await pages.agent2.page.evaluate(() => {
    const input = document.querySelector('input[aria-label="Phone number or contact"]');
    const box = input?.closest(".dial-box");
    const help = document.querySelector(".dial-help");
    const btn = input?.closest("form")?.querySelector("button.primary");
    return {
      value: input?.value ?? "", prefix: box?.classList.contains("has-prefix") ?? false,
      hasPrefixText: Boolean(box?.querySelector(".dial-prefix")),
      help: (help?.textContent || "").replace(/\s+/g, " ").trim(),
      callDisabled: Boolean(btn?.disabled),
    };
  });
  check("new dial box formats a 10-digit number and enables Call",
    dialState.prefix && dialState.hasPrefixText && dialState.callDisabled === false && /867-5388|8675388|867 5388/.test(dialState.value),
    dialState);
  await shot("agent2", "r-dial-box", { wait: 220 });
  await pages.agent2.page.locator(".dialer button.primary").click();
  const outCall = await waitState("outbound call created", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.direction === "outbound" && c.agent_id === "agt_luis" && c.state !== "ended");
    return call || null;
  }, 15000, 100);
  const outFake = await day.waitFake("fake dialles destination", (c) =>
    c.direction === "outgoing" && c.to === OUT_DEST, 15000);
  check("dial box calls the typed number", outFake.to === OUT_DEST, { to: outFake.to, callId: outCall.id });
  simulateAnswer(outFake.call_control_id);
  const outBridged = await waitState("outbound bridged", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === outCall.id);
    return call && call.state === "bridged" && call.agent_id === "agt_luis" ? call : null;
  }, 20000, 120);
  const outRelay = await waitRelay("outbound relay talk Luis", outBridged.id, (stats) =>
    stats.hold === false && sameSet(stats.talk, ["agt_luis"]));
  check("outbound caller hears Luis", sameSet(outRelay.talk, ["agt_luis"]), outRelay.talk);
  await waitText("agent2", "outbound connected", /Connected/i);
  await clickRole("agent2", "section.callbar button.hangup");
  await waitState("outbound ended", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === outBridged.id);
    return call && call.state === "ended" ? call : null;
  }, 15000, 100);
  await waitText("agent2", "outbound wrap-up", /Finish wrap-up/i);
  await pages.agent2.page.locator("form.notes textarea").fill("Fictional outbound call from the dial box.").catch(async () => {});
  await pages.agent2.page.locator("form.notes label.pick", { hasText: "Resolved" }).first().click();
  await clickRole("agent2", "form.notes button.primary");
  await waitState("outbound outcome saved", (state) => {
    const live = (state.snapshot?.calls ?? []).some((c) => c.id === outBridged.id);
    const agent = state.snapshot?.agents?.find((a) => a.id === "agt_luis");
    return !live && agent?.status === "Available" ? state : null;
  }, 15000, 120);
  const outSaved = await until("outbound call saved in History", async () => {
    const fin = await finishedState();
    const row = (fin.calls ?? []).find((c) => c.id === outBridged.id);
    return row && row.disposition === "Resolved" ? row : null;
  }, 15000, 150);
  check("outbound call saved with Resolved", outSaved.disposition === "Resolved");
  await waitIdle("agent2", "idle after outbound");
  await day.setStatus("agent2", "agt_luis", "Away");

  // ===== Phase 6: reload in a call, lock/unlock, second tab =====
  const reloadPhone = CALLERS[6];
  const reloadCc = await dial(reloadPhone, "1");
  await gotoPage("agent1", "#work", WORK_TITLE);
  await pages.agent1.page.selectOption('select[aria-label="Availability"]', "Available");
  const reloadCall = await waitState("call rings Maya for reload test", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.caller_number === reloadPhone && c.state === "agent_ringing");
    return call && call.offered_agent_id === "agt_maya" ? call : null;
  }, 15000, 100);
  await waitUi("agent1", "answer button visible", () => Boolean(document.querySelector("section.callbar button.answer")));
  await clickRole("agent1", "section.callbar button.answer");
  const reloadBridged = await waitState("Maya bridged for reload test", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === reloadCall.id);
    return call && call.state === "bridged" && call.agent_id === "agt_maya" ? call : null;
  }, 20000, 120);
  const callId = reloadBridged.id;
  await waitRelay("relay reload call live", callId, (stats) =>
    stats.telnyxReady && stats.hold === false && sameSet(stats.talk, ["agt_maya"]) &&
    (stats.browsers ?? []).some((b) => b.user === "agt_maya" && b.socket != null));

  // Stop app, backdate Luis's (Away) and Maya's (on call) sessions, start again.
  const ignoreRestartNoise = () => {
    for (const role of Object.keys(pages)) {
      day.ignoreConsoleError(role, "ERR_CONNECTION_REFUSED");
      day.ignoreConsoleError(role, "ERR_CONNECTION_RESET");
      day.ignoreConsoleError(role, "ERR_INCOMPLETE_CHUNKED_ENCODING");
      day.ignoreConsoleError(role, "Failed to fetch");
      day.ignoreConsoleError(role, "status of 401");
      day.ignoreConsoleError(role, "status of 403");
      day.ignoreConsoleError(role, "Load failed");
    }
  };
  const people = await apiGet("/api/people");
  const luisId = (people.people ?? []).find((p) => p.username === PEOPLE.agent2.username)?.id;
  const mayaId = (people.people ?? []).find((p) => p.username === PEOPLE.agent1.username)?.id;
  await day.stopNext();
  const sessions = day.listCenterRecords("session:");
  const luisSession = sessions.find((s) => s.value?.user_id === luisId && !s.value.revoked_at);
  const mayaSession = sessions.find((s) => s.value?.user_id === mayaId && !s.value.revoked_at);
  check("both active sessions found before backdating", Boolean(luisSession && mayaSession),
    { luisId, mayaId, keys: sessions.map((s) => s.key) });
  const idlePast = new Date(Date.now() - 20 * 60 * 1000).toISOString();
  if (luisSession) day.updateCenterRecord(luisSession.key, (rec) => ({ ...rec, idle_at: idlePast }));
  if (mayaSession) day.updateCenterRecord(mayaSession.key, (rec) => ({ ...rec, idle_at: idlePast }));
  const restarted = await day.startNext();
  ignoreRestartNoise();
  check("app restarted after backdating sessions", restarted.ok === true, restarted);
  const survives = await waitState("call survives restart", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === callId);
    return call && call.state === "bridged" && call.agent_id === "agt_maya" ? call : null;
  }, 20000, 150);
  check("live call is still bridged after restart", survives.state === "bridged" && survives.agent_id === "agt_maya");

  // Away Luis lands on Locked; unlock with his password.
  await sleep(1800);
  ignoreRestartNoise();
  await pages.agent2.page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
  const luisLocked = await until("Luis locked screen", async () => {
    try {
      return await pages.agent2.page.evaluate(() => {
        const text = (document.body?.innerText || "").replace(/\s+/g, " ");
        const input = document.querySelector('input[name="password"]');
        const unlock = Array.from(document.querySelectorAll("button")).some((b) => /^Unlock$/.test((b.textContent || "").trim()));
        return input && unlock && /Locked/.test(text) && /Enter your password to unlock/i.test(text) ? { text: text.slice(0, 240) } : null;
      });
    } catch { return null; }
  }, 60000, 150);
  check("Away Luis shows Locked after the idle backdate and restart",
    /Locked/.test(luisLocked.text) && /Enter your password to unlock/i.test(luisLocked.text), luisLocked.text);
  await shot("agent2", "r-locked", { wait: 200 });
  await pages.agent2.page.fill('input[name="password"]', PEOPLE.agent2.password);
  await pages.agent2.page.getByRole("button", { name: "Unlock", exact: true }).click();
  await day.waitTitle("agent2", WORK_TITLE, 20000);
  await waitUi("agent2", "Luis back in workspace", () => Boolean(
    document.querySelector(".me-name") && /Luis Ortega/.test(document.querySelector(".me-name")?.textContent || ""),
  ));
  await waitPhoneReady("agent2");
  const luisStatusAfterUnlock = (await snapshot()).agents?.find((a) => a.id === "agt_luis")?.status;
  check("Luis unlocks with his password and is back in My work still Away", luisStatusAfterUnlock === "Away", luisStatusAfterUnlock);

  // On-call Maya is not locked.
  const mayaMe = await pages.agent1.context.request.get(ORIGIN + "/api/auth/me");
  const mayaMeData = await mayaMe.json().catch(() => null);
  check("Maya on a live call is not locked", mayaMe.status() === 200 && mayaMeData?.signed_in === true && mayaMeData?.locked === false,
    { status: mayaMe.status(), locked: mayaMeData?.locked ?? null });

  // Reload Maya's page during the call: she lands back on the connected call.
  await pages.agent1.page.reload({ waitUntil: "domcontentloaded" });
  const reloaded = await until("Maya reloads into her call", async () => {
    try {
      return await pages.agent1.page.evaluate((title) => {
        const text = (document.body?.innerText || "").replace(/\s+/g, " ");
        const chip = document.querySelector("button.sp-chip")?.getAttribute("data-status") || "";
        return document.title === title && !document.querySelector('input[name="password"]') &&
          /Connected/i.test(text) && /Inbound caller/.test(text)
          ? { chip, hasConnected: /Connected/i.test(text), hasInbound: /Inbound caller/.test(text), text: text.slice(0, 240) }
          : null;
      }, WORK_TITLE);
    } catch { return null; }
  }, 30000, 200);
  check("reloaded page stays in the workspace on the connected call",
    reloaded.hasConnected && reloaded.hasInbound && !/Locked/.test(reloaded.text), reloaded);
  const rejoined = await waitRelay("Maya rejoins after reload", callId, (stats) =>
    stats.telnyxReady && stats.hold === false && sameSet(stats.talk, ["agt_maya"]) &&
    (stats.browsers ?? []).some((b) => b.user === "agt_maya" && b.socket != null));
  check("after reload Maya rejoins the call and sound is two-way again",
    sameSet(rejoined.talk, ["agt_maya"]) && rejoined.hold === false, { talk: rejoined.talk });
  await until("browser-lost notice clears after reload", async () => {
    const agent = (await snapshot()).agents?.find((a) => a.id === "agt_maya");
    const text = await pageText("agent1");
    return agent && agent.softphone_notice == null && !/Your browser lost the call/.test(text) ? true : null;
  }, 10000, 150);
  check("browser-lost notice clears once Maya is back in the call", true);
  await shot("agent1", "r-in-call-reloaded", { wait: 220 });

  // Second tab in the same context opens as Another tab and can take the phone.
  const oldTabId = await pages.agent1.page.evaluate(() => sessionStorage.getItem("cc-softphone-tab"));
  const newTab = await pages.agent1.context.newPage();
  newTab.on("pageerror", (e) => pages.agent1.errs.push(`agent1-newtab pageerror: ${e.message}`));
  newTab.on("console", (m) => {
    if (m.type() === "error") pages.agent1.errs.push(`agent1-newtab console: ${m.text().slice(0, 300)}`);
  });
  newTab.on("response", (r) => { if (r.status() >= 500) pages.agent1.errs.push(`agent1-newtab http ${r.status()}`); });
  await newTab.setViewportSize({ width: 1440, height: 900 });
  await newTab.goto(ORIGIN + "/", { waitUntil: "domcontentloaded" });
  const otherTab = await until("second tab shows other-tab", async () => {
    try {
      return await newTab.evaluate((title) => {
        const chip = document.querySelector("button.sp-chip")?.getAttribute("data-status") || "";
        const text = (document.body?.innerText || "").replace(/\s+/g, " ");
        return document.title === title && chip === "other-tab" ? { chip, text: text.slice(0, 240) } : null;
      }, WORK_TITLE);
    } catch { return null; }
  }, 25000, 150);
  check("second tab opens as Another tab and does not take the call", otherTab.chip === "other-tab", otherTab);
  await shot("agent1", "r-second-tab", { page: newTab, wait: 200 });
  await newTab.locator("button.sp-chip").click();
  await newTab.locator('section.sp-panel[aria-label="Phone setup"]').waitFor({ state: "visible", timeout: 10000 });
  const newPanelText = await newTab.evaluate(() =>
    (document.querySelector('section.sp-panel[aria-label="Phone setup"]')?.innerText || "").replace(/\s+/g, " "));
  check("second tab says the phone is open in another tab and offers Use it here",
    /Your phone is open in another tab/i.test(newPanelText) && /Use it here/.test(newPanelText), newPanelText.slice(0, 220));
  await newTab.locator('section.sp-panel[aria-label="Phone setup"] button.sp-action').click();
  const newTabId = await newTab.evaluate(() => sessionStorage.getItem("cc-softphone-tab"));
  const moved = await waitRelay("phone moved to second tab", callId, (stats) => {
    const maya = (stats.browsers ?? []).find((b) => b.user === "agt_maya");
    return maya?.socket != null && maya?.tab === newTabId && sameSet(stats.talk, ["agt_maya"]) && stats.hold === false ? stats : null;
  });
  check("Use it here moves the call to the second tab",
    moved && newTabId !== oldTabId, { oldTabId, newTabId });
  const oldTabState = await pages.agent1.page.evaluate(() => document.querySelector("button.sp-chip")?.getAttribute("data-status") || "");
  check("first tab becomes Another tab while second holds the phone", oldTabState === "other-tab", oldTabState);

  // Take the phone back to the first tab and finish the call there.
  await pages.agent1.page.locator("button.sp-chip").click();
  await pages.agent1.page.locator('section.sp-panel[aria-label="Phone setup"]').waitFor({ state: "visible", timeout: 10000 });
  await pages.agent1.page.locator('section.sp-panel[aria-label="Phone setup"] button.sp-action').click();
  await waitRelay("phone back on first tab", callId, (stats) => {
    const maya = (stats.browsers ?? []).find((b) => b.user === "agt_maya");
    return maya?.socket != null && maya?.tab === oldTabId && sameSet(stats.talk, ["agt_maya"]) && stats.hold === false;
  });
  await newTab.close().catch(() => {});
  await pages.agent1.page.locator('section.sp-panel[aria-label="Phone setup"] button', { hasText: "Close" }).first().click().catch(() => {});
  await gotoPage("agent1", "#work", WORK_TITLE);
  await waitUi("agent1", "live controls back", () => Boolean(document.querySelector("section.callbar button.hangup")), 12000);
  await shot("agent1", "r-call-after-tabs", { wait: 220 });
  await clickRole("agent1", "section.callbar button.hangup");
  await waitState("reload call ended", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === callId);
    return call && call.state === "ended" ? call : null;
  }, 15000, 100);
  await waitText("agent1", "reload wrap-up", /Finish wrap-up/i);
  await pages.agent1.page.locator("form.notes label.pick", { hasText: "Resolved" }).first().click();
  await clickRole("agent1", "form.notes button.primary");
  await waitState("reload call outcome saved", (state) => {
    const live = (state.snapshot?.calls ?? []).some((c) => c.id === callId);
    const agent = state.snapshot?.agents?.find((a) => a.id === "agt_maya");
    return !live && agent?.status === "Available" ? state : null;
  }, 15000, 120);
  await waitIdle("agent1", "idle after reload call");
  await day.setStatus("agent1", "agt_maya", "Away");

  // ===== Phase 7: password reset for supervisor Priya =====
  await gotoPage("admin", "#setup", SETUP_TITLE);
  await adminPage.locator("section.access-people").waitFor({ state: "visible", timeout: 15000 });
  await adminPage.locator('button[aria-label="Reset password for Priya Shah"]').click();
  const resetCard = adminPage.locator("section.access-temp");
  await resetCard.waitFor({ state: "visible", timeout: 15000 });
  const resetTemp = ((await resetCard.locator(".access-temp-password").textContent()) || "").trim();
  const resetText = await pageText("admin");
  check("password reset shows a one-time password",
    resetTemp.length >= 8 && /Reset access for Priya Shah/i.test(resetText) && /Temporary password/i.test(resetText),
    { len: resetTemp.length, text: resetText.slice(0, 200) });
  await shot("admin", "r-reset-temp", { scrollSelector: "section.access-temp", wait: 200 });
  const priyaMe = await pages.supervisor.context.request.get(ORIGIN + "/api/auth/me");
  const priyaData = await priyaMe.json().catch(() => null);
  check("Priya's old session is revoked by the password reset",
    priyaMe.status() === 401 || priyaMe.status() === 403,
    { status: priyaMe.status(), code: priyaData?.code ?? null });
  day.ignoreConsoleError("supervisor", "status of 401");
  day.ignoreConsoleError("supervisor", "status of 403");
  await pages.supervisor.page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
  await until("Priya back to sign-in screen", async () => {
    const txt = await pages.supervisor.page.evaluate(() => (document.body?.innerText || "").replace(/\s+/g, " "));
    return /Sign in/i.test(txt) && Boolean(await pages.supervisor.page.locator('input[name="username"]').count());
  }, 15000, 150);
  await day.signInAgain("supervisor", resetTemp);
  await waitPhoneReady("supervisor");
  await setStatusSafe("supervisor", "agt_priya", "Away");
  check("Priya signs in again with the reset password and changes it", true);

  // ===== Phase 8: removal in a call =====
  await gotoPage("agent2", "#work", WORK_TITLE);
  await day.setStatus("agent2", "agt_luis", "Available");
  const removePhone = CALLERS[7];
  const removeCc = await dial(removePhone, "1");
  const removeCall = await waitState("call rings Luis for removal test", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.caller_number === removePhone && c.state === "agent_ringing");
    return call && call.offered_agent_id === "agt_luis" ? call : null;
  }, 15000, 100);
  await waitUi("agent2", "answer button visible", () => Boolean(document.querySelector("section.callbar button.answer")));
  await clickRole("agent2", "section.callbar button.answer");
  const luisBridged = await waitState("Luis bridged", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === removeCall.id);
    return call && call.state === "bridged" && call.agent_id === "agt_luis" ? call : null;
  }, 20000, 120);
  const removeCallId = luisBridged.id;
  const luisLiveStats = await waitRelay("relay caller hears Luis", removeCallId, (stats) =>
    stats.hold === false && sameSet(stats.talk, ["agt_luis"]) && (stats.browsers ?? []).some((b) => b.user === "agt_luis" && b.socket != null));
  check("before removal the caller hears Luis only", sameSet(luisLiveStats.talk, ["agt_luis"]), luisLiveStats.talk);

  await gotoPage("admin", "#setup", SETUP_TITLE);
  await adminPage.locator("section.access-people").waitFor({ state: "visible", timeout: 12000 });
  await adminPage.locator('button[aria-label="Remove Luis Ortega"]').click();
  const confirm = adminPage.locator('[aria-label="Confirm remove Luis Ortega"]');
  await confirm.waitFor({ state: "visible", timeout: 10000 });
  const confirmText = (await confirm.innerText()).replace(/\s+/g, " ").trim();
  check("remove confirmation explains the live call returns to the line",
    /Inbound call/i.test(confirmText) && /goes back to the line/i.test(confirmText), confirmText.slice(0, 220));
  day.ignoreConsoleError("agent2", "status of 401");
  day.ignoreConsoleError("agent2", "status of 403");
  await confirm.locator("button.primary").click();
  await until("admin sees Luis removed", async () => {
    const txt = await pageText("admin");
    const data = await apiGet("/api/people");
    const luis = (data.people ?? []).find((p) => p.display_name === "Luis Ortega");
    return /Removed Luis Ortega\. Their access ended\./.test(txt) && luis && luis.active === false;
  }, 15000, 150);
  check("People setup shows Luis inactive", true);

  const returned = await waitState("call returned to the line", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === removeCallId);
    if (!call || call.state === "ended") return null;
    if (call.state !== "queued" || call.queue_id !== "q_intake") return null;
    if (call.agent_id === "agt_luis" || call.offered_agent_id === "agt_luis") return null;
    return call;
  }, 15000, 100);
  check("removing Luis returns his live caller to the line",
    returned.state === "queued" && returned.queue_id === "q_intake" && returned.agent_id == null,
    { state: returned.state, queue: returned.queue_id, owner: returned.agent_id ?? null, offered: returned.offered_agent_id ?? null });
  const stillOpen = fake.calls.get(removeCc);
  check("the caller leg stays open after removal", Boolean(stillOpen) && stillOpen.state !== "hangup" && !stillOpen.ended_at,
    stillOpen ? { state: stillOpen.state, ended: stillOpen.ended_at ? true : false } : null);

  const luisMe = await pages.agent2.context.request.get(ORIGIN + "/api/auth/me");
  const luisMeData = await luisMe.json().catch(() => null);
  check("Luis's session is revoked after removal", luisMe.status() === 401 && luisMeData?.code === "ACCESS_ENDED",
    { status: luisMe.status(), code: luisMeData?.code ?? null });
  day.ignoreConsoleError("agent2", "status of 401");
  day.ignoreConsoleError("agent2", "status of 403");
  const luisGone = await until("Luis window shows access ended", async () => {
    const txt = await pages.agent2.page.evaluate(() => document.body?.innerText || "");
    return /Access ended/i.test(txt) && /Sign in/i.test(txt) ? txt : null;
  }, 15000, 150);
  check("Luis's window ends with an access-ended screen",
    /Access ended/i.test(luisGone) && /access was removed/i.test(luisGone), luisGone.slice(0, 220));
  await shot("agent2", "r-access-ended", { wait: 200 });

  // The caller returned to the queue is offered to Maya, served and finished.
  await gotoPage("agent1", "#work", WORK_TITLE);
  await pages.agent1.page.selectOption('select[aria-label="Availability"]', "Available");
  const reOffered = await waitState("returned caller offered to Maya", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === removeCallId);
    return call && call.state === "agent_ringing" && call.offered_agent_id === "agt_maya" ? call : null;
  }, 15000, 120);
  await waitUi("agent1", "answer button visible", () => Boolean(document.querySelector("section.callbar button.answer")), 12000);
  await clickRole("agent1", "section.callbar button.answer");
  const mayaTook = await waitState("Maya takes returned caller", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === removeCallId);
    return call && call.state === "bridged" && call.agent_id === "agt_maya" ? call : null;
  }, 20000, 120);
  const tookStats = await waitRelay("relay caller hears Maya after takeover", removeCallId, (stats) =>
    stats.hold === false && sameSet(stats.talk, ["agt_maya"]) && (stats.browsers ?? []).some((b) => b.user === "agt_maya" && b.socket != null));
  check("Maya takes the returned caller and hears them",
    mayaTook.agent_id === "agt_maya" && sameSet(tookStats.talk, ["agt_maya"]), { talk: tookStats.talk });
  await clickRole("agent1", "section.callbar button.hangup");
  await waitState("takeover call ended", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === removeCallId);
    return call && call.state === "ended" ? call : null;
  }, 15000, 100);
  await waitText("agent1", "takeover wrap-up", /Finish wrap-up/i);
  await pages.agent1.page.locator("form.notes label.pick", { hasText: "Resolved" }).first().click();
  await clickRole("agent1", "form.notes button.primary");
  const takeoverFin = await until("takeover call finished", async () => {
    const fin = await finishedState();
    const row = (fin.calls ?? []).find((c) => c.id === removeCallId);
    const luisParts = (row?.parts ?? []).filter((p) => p.agent_id === "agt_luis");
    const luisGone = luisParts.length === 0 || luisParts.every((p) => p.ended_at && p.end_reason === "removed");
    return row && row.disposition === "Resolved" && row.agent_id === "agt_maya" && luisGone
      ? row : null;
  }, 15000, 150);
  check("takeover call finished Resolved under Maya after Luis was removed", true);
  await waitIdle("agent1", "idle after takeover");
  await day.setStatus("agent1", "agt_maya", "Away");

  // Restore Luis, sign him in with a temporary password and change it.
  await gotoPage("admin", "#setup", SETUP_TITLE);
  await adminPage.locator("section.access-people").waitFor({ state: "visible", timeout: 12000 });
  await adminPage.locator('button[aria-label="Restore Luis Ortega"]').click();
  await resetCard.waitFor({ state: "visible", timeout: 15000 });
  const restoredTemp = ((await resetCard.locator(".access-temp-password").textContent()) || "").trim();
  check("Luis restored with a one-time password", restoredTemp.length >= 8, restoredTemp.length);
  await day.signInAgain("agent2", restoredTemp);
  await waitPhoneReady("agent2");
  await setStatusSafe("agent2", "agt_luis", "Away");
  check("Luis signs in again after restore and is Away", true);

  // ===== Phase 9: final History and audit =====
  await gotoPage("admin", "#history", HISTORY_TITLE);
  const fin = await finishedState();
  const finishedRows = new Map((fin.calls ?? []).map((r) => [r.id, r]));
  for (const [label, id, agentId] of [
    ["first call", intakeCallId, "agt_maya"],
    ["callback call", cbBridged.id, "agt_maya"],
    ["outbound call", outBridged.id, "agt_luis"],
    ["reload call", callId, "agt_maya"],
    ["takeover call", removeCallId, "agt_maya"],
  ]) {
    const row = finishedRows.get(id);
    check(`History has ${label}`, Boolean(row) && row.disposition === "Resolved" && row.agent_id === agentId,
      row ? { id: row.id, disposition: row.disposition, agent: row.agent_id } : null);
  }
  const oldFixtureRow = finishedRows.get("call_finished_1");
  check("History still has the old changeover call", Boolean(oldFixtureRow), oldFixtureRow?.id ?? null);
  const histText = await waitText("admin", "history final", /Resolved/i);
  check("History page shows Resolved rows", /Resolved/.test(histText));
  await shot("admin", "r-history-final", { wait: 220 });

  const allAudit = await auditEntries();
  const actions = new Set(allAudit.map((e) => e.action));
  for (const want of [
    "user.created", "user.password_changed", "user.reset", "user.removed", "user.restored",
    "call.answer", "call.hold", "call.unhold", "call.dtmf", "call.hangup", "call.outbound", "call.dispose",
    "access.removed_from_call", "callback.claim", "lines.save_settings",
  ]) {
    const hit = allAudit.some((e) => e.action === want && e.created_at && (e.user_id == null || /^person_/.test(String(e.user_id))));
    check(`audit records ${want}`, hit, { actions: [...actions].filter((a) => a === want) });
  }

  // Point 3: turn both switches on with the relay and site restarted and check
  // Transfer and line limits appear and work once.
  if (process.env.DAY_ON_AFTER_R === "1") {
    const { runSwitchOn } = await import("./step-r-on.mjs");
    await runSwitchOn(day);
  }

  await sleep(200);
}
