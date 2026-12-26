// Step g: idle lock and unlock around a live call, reload during a call,
// a second tab taking the phone over, and a restart in the middle of a
// transfer.
export async function run(day) {
  const {
    check, note, until, sleep, pages, inbound, waitGather, waitState,
    pressDigits, safeRoomStats, gotoPage, shotRole, setStatus, expectAudit,
    waitUi, waitIdle, clickRole, finishedState, WORK_TITLE, ORIGIN, PEOPLE,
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
  const phoneReady = (role) => until(`${role} phone ready`, async () => {
    try {
      return await pages[role].page.evaluate(
        () => document.querySelector('button.sp-chip[data-status="ready"]') !== null,
      );
    } catch { return false; }
  }, 25000, 150);
  // Next dev can send another reload a second or two after its server comes
  // back. Wait for the page to hold still so its presence is really there
  // when another tab asks who owns the phone.
  async function settlePage(role, quietMs = 3000, timeout = 20000) {
    return until(`${role} page settles`, async () => {
      try {
        const page = pages[role].page;
        const mark = `${Date.now()}-${Math.random()}`;
        await page.evaluate((m) => { window.__daySettle = m; }, mark);
        await sleep(quietMs);
        return await page.evaluate(({ mark: want, title: wantTitle }) => {
          if (window.__daySettle !== want) return null;
          if (document.title !== wantTitle || document.querySelector('input[name="password"]')) return null;
          const chip = document.querySelector("button.sp-chip")?.getAttribute("data-status") || "";
          const text = (document.body?.innerText || "").replace(/\s+/g, " ");
          return { chip: chip || null, connected: /Connected/i.test(text), ready: document.readyState };
        }, { mark, title: WORK_TITLE });
      } catch { return null; }
    }, timeout, 100);
  }

  // Audible rules from the relay room (same as step e).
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
  await phoneReady("agent1");
  await phoneReady("agent2");

  // ---- First call is live with Maya.
  const phone = "+12028675431";
  const fakeCall = inbound(phone);
  const cc = fakeCall.call_control_id;
  await waitGather(cc);
  pressDigits(cc, "1");
  await waitState("offered to Maya", (state) => {
    const call = (state.snapshot?.calls ?? []).find(
      (c) => c.caller_number === phone && c.queue_id === "q_intake" && c.state === "agent_ringing",
    );
    return call && call.offered_agent_id === "agt_maya" ? call : null;
  }, 15000, 100);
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
  check("before the restart the caller hears Maya and Maya hears the caller",
    sameSet(audible(live, "@caller"), ["agt_maya"]) && sameSet(audible(live, "agt_maya"), ["@caller"]),
    { talk: live.talk, heard: sayAudible(live) });

  // ---- Stop the app; backdate Luis's and Maya's sessions; start again.
  const ignoreRestartNoise = () => {
    for (const role of Object.keys(pages)) {
      day.ignoreConsoleError(role, "ERR_CONNECTION_REFUSED");
      day.ignoreConsoleError(role, "ERR_CONNECTION_RESET");
      day.ignoreConsoleError(role, "ERR_INCOMPLETE_CHUNKED_ENCODING");
      day.ignoreConsoleError(role, "Failed to fetch");
    }
  };
  await day.stopNext();
  const sessions = day.listCenterRecords("session:");
  const luisSession = sessions.find((s) => s.value?.user_id === "person_luis" && !s.value.revoked_at);
  const mayaSession = sessions.find((s) => s.value?.user_id === "person_maya" && !s.value.revoked_at);
  check("both active sessions found before backdating",
    Boolean(luisSession) && Boolean(mayaSession), { keys: sessions.map((s) => s.key) });
  const idlePast = new Date(Date.now() - 20 * 60 * 1000).toISOString();
  day.updateCenterRecord(luisSession.key, (rec) => ({ ...rec, idle_at: idlePast }));
  day.updateCenterRecord(mayaSession.key, (rec) => ({ ...rec, idle_at: idlePast }));
  const restarted = await day.startNext();
  ignoreRestartNoise();
  check("app restarted after backdating the sessions", restarted.ok === true, restarted);
  const afterRestart = await waitState("call survives the restart", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === callId);
    return call && call.state === "bridged" && call.agent_id === "agt_maya" ? call : null;
  }, 20000, 150);
  check("the live call is still bridged after the app restart",
    afterRestart.state === "bridged" && afterRestart.agent_id === "agt_maya",
    { id: afterRestart.id, state: afterRestart.state, agent: afterRestart.agent_id });

  // ---- Away Luis reloads and lands on the Locked screen; unlock with his password.
  // Next dev sends every open page a reload when its dev server comes back.
  // Let those settle before the explicit reload so they do not abort its chunks.
  await sleep(2500);
  // Luis's backdated session answers its next poll with the expected 401
  // that puts his page on the Locked screen; clear that known response.
  day.ignoreConsoleError("agent2", "status of 401");
  await pages.agent2.page.reload({ waitUntil: "domcontentloaded" });
  const luisLocked = await until("Luis locked screen", async () => {
    try {
      return await pages.agent2.page.evaluate(() => {
        const text = (document.body?.innerText || "").replace(/\s+/g, " ");
        const input = document.querySelector('input[name="password"]');
        const unlock = Array.from(document.querySelectorAll("button")).some((b) => /^Unlock$/.test((b.textContent || "").trim()));
        return input && unlock && /Locked/.test(text) && /Enter your password to unlock/i.test(text)
          ? { text: text.slice(0, 240) } : null;
      });
    } catch { return null; }
  }, 60000, 150);
  check("Away Luis's window shows Locked after the idle backdate and restart",
    /Locked/.test(luisLocked.text) && /Enter your password to unlock/i.test(luisLocked.text),
    luisLocked.text);
  await shotRole("agent2", "g-locked", { wait: 200 });
  await pages.agent2.page.fill('input[name="password"]', PEOPLE.agent2.password);
  await pages.agent2.page.getByRole("button", { name: "Unlock", exact: true }).click();
  await day.waitTitle("agent2", WORK_TITLE, 20000);
  await waitUi("agent2", "Luis back in workspace", () => Boolean(
    document.querySelector(".me-name") && /Luis Ortega/.test(document.querySelector(".me-name")?.textContent || ""),
  ));
  await phoneReady("agent2");
  const luisStatus = (await day.snapshot()).agents?.find((a) => a.id === "agt_luis")?.status;
  check("Luis unlocks with his password and is back in My work, still Away",
    luisStatus === "Away", { status: luisStatus });

  // ---- Maya's backdated session is protected by her live call: no lock.
  const mayaMeRes = await pages.agent1.context.request.get(ORIGIN + "/api/auth/me");
  const mayaMe = await mayaMeRes.json().catch(() => null);
  check("Maya's session is not locked while she is on the live call",
    mayaMeRes.status() === 200 && mayaMe?.signed_in === true && mayaMe?.locked === false,
    { status: mayaMeRes.status(), locked: mayaMe?.locked ?? null });
  await pages.agent1.page.reload({ waitUntil: "domcontentloaded" });
  const mayaReloaded = await until("Maya reloads straight into her call", async () => {
    try {
      return await pages.agent1.page.evaluate((wantTitle) => {
        const text = (document.body?.innerText || "").replace(/\s+/g, " ");
        const locked = Boolean(document.querySelector('input[name="password"]'));
        const chip = document.querySelector("button.sp-chip")?.getAttribute("data-status") || "";
        return document.title === wantTitle && !locked && /Connected/i.test(text) && /Inbound caller/.test(text)
          ? { title: document.title, chip, text: text.slice(0, 300) } : null;
      }, WORK_TITLE);
    } catch { return null; }
  }, 25000, 200);
  check("Maya's reloaded page stays in the workspace on the connected call",
    !/Locked/.test(mayaReloaded.text) && /Connected/i.test(mayaReloaded.text),
    { chip: mayaReloaded.chip, text: mayaReloaded.text.slice(0, 220) });
  const rejoined = await waitRelay("relay Maya rejoined after reload", callId, (stats) =>
    stats.telnyxReady && stats.hold === false && sameSet(stats.talk, ["agt_maya"]) &&
    (stats.browsers ?? []).some((b) => b.user === "agt_maya" && b.socket != null),
  );
  check("after the reload Maya rejoins the call and sound is two-way again",
    sameSet(audible(rejoined, "@caller"), ["agt_maya"]) && sameSet(audible(rejoined, "agt_maya"), ["@caller"]),
    { talk: rejoined.talk, heard: sayAudible(rejoined), chip: mayaReloaded.chip });
  const settled = await settlePage("agent1");
  const settledRoom = await waitRelay("relay Maya settled on the call", callId, (stats) =>
    stats.telnyxReady && stats.hold === false && sameSet(stats.talk, ["agt_maya"]) &&
    (stats.browsers ?? []).some((b) => b.user === "agt_maya" && b.socket != null),
  );
  note("Maya settled before the second tab", { chip: settled.chip, talk: settledRoom.talk });

  // ---- A second tab on the same browser context is Another tab.
  const oldTabId = await pages.agent1.page.evaluate(() => sessionStorage.getItem("cc-softphone-tab"));
  note("presence before second tab", { oldTabId, presence: day.readCenterRecord("presence:agt_maya") });
  const newTabLog = [];
  const oldLog = [];
  const oldNavs = [];
  const oldOnConsole = (m) => { if (oldLog.length < 40) oldLog.push(`${m.type()}: ${m.text().slice(0, 180)}`); };
  const oldOnNav = (f) => { if (oldNavs.length < 10) oldNavs.push(f.url()); };
  pages.agent1.page.on("console", oldOnConsole);
  pages.agent1.page.on("framenavigated", oldOnNav);
  const newTab = await pages.agent1.context.newPage();
  newTab.on("pageerror", (e) => pages.agent1.errs.push(`agent1-newtab pageerror: ${e.message}`));
  newTab.on("console", (m) => {
    if (m.type() === "error") pages.agent1.errs.push(`agent1-newtab console: ${m.text().slice(0, 300)}`);
  });
  newTab.on("request", (req) => {
    if (req.url().includes("/api/softphone/presence")) newTabLog.push({ req: req.postData() });
  });
  newTab.on("response", async (r) => {
    if (r.url().includes("/api/softphone/presence")) {
      let body = "";
      try { body = await r.text(); } catch {}
      newTabLog.push({ status: r.status(), body: body.slice(0, 200), forBody: r.request().postData() });
    }
    if (r.status() >= 500) pages.agent1.errs.push(`agent1-newtab http ${r.status()}`);
  });
  await newTab.setViewportSize({ width: 1440, height: 900 });
  await newTab.goto(ORIGIN + "/", { waitUntil: "domcontentloaded" });
  let otherTab;
  try {
    otherTab = await until("second tab shows other-tab", async () => {
      try {
        return await newTab.evaluate((wantTitle) => {
          const chip = document.querySelector("button.sp-chip")?.getAttribute("data-status") || "";
          const text = (document.body?.innerText || "").replace(/\s+/g, " ");
          return document.title === wantTitle && chip === "other-tab"
            ? { chip, text: text.slice(0, 240) } : null;
        }, WORK_TITLE);
      } catch { return null; }
    }, 25000, 150);
  } catch (err) {
    note("second tab debug", {
      oldLog,
      oldNavs,
      newTabLog: newTabLog.slice(0, 14),
      presenceNow: day.readCenterRecord("presence:agt_maya"),
      oldChip: await pages.agent1.page.evaluate(
        () => document.querySelector("button.sp-chip")?.getAttribute("data-status") || null,
      ).catch(() => null),
      newChip: await newTab.evaluate(
        () => document.querySelector("button.sp-chip")?.getAttribute("data-status") || null,
      ).catch(() => null),
      newTabId: await newTab.evaluate(
        () => sessionStorage.getItem("cc-softphone-tab"),
      ).catch(() => null),
    });
    throw err;
  }
  check("the second tab opens as Another tab and does not take the call",
    otherTab.chip === "other-tab", otherTab.text);
  const stillOld = await waitRelay("relay old tab keeps the Maya socket while second tab waits", callId, (stats) => {
    const maya = (stats.browsers ?? []).find((b) => b.user === "agt_maya");
    return maya?.socket != null && maya?.tab === oldTabId &&
      sameSet(stats.talk, ["agt_maya"]) && stats.hold === false ? stats : null;
  });
  const oldBrowser = (stillOld?.browsers ?? []).find((b) => b.user === "agt_maya");
  check("while the second tab waits, the first tab still has the only Maya socket",
    oldBrowser?.socket != null && oldBrowser?.tab === oldTabId &&
    sameSet(stillOld?.talk, ["agt_maya"]) && stillOld?.hold === false,
    { tab: oldBrowser?.tab ?? null, oldTabId, socket: oldBrowser?.socket ?? null });

  await newTab.locator("button.sp-chip").click();
  await newTab.locator('section.sp-panel[aria-label="Phone setup"]').waitFor({ state: "visible", timeout: 10000 });
  const newPanelText = await newTab.evaluate(
    () => (document.querySelector('section.sp-panel[aria-label="Phone setup"]')?.innerText || "").replace(/\s+/g, " "),
  );
  check("the second tab says the phone is open in another tab and offers Use it here",
    /Your phone is open in another tab/i.test(newPanelText) && /Use it here/.test(newPanelText),
    newPanelText.slice(0, 260));
  await newTab.locator('section.sp-panel[aria-label="Phone setup"] button.sp-action').click();
  const newTabId = await newTab.evaluate(() => sessionStorage.getItem("cc-softphone-tab"));
  const moved = await waitRelay("relay phone moved to new tab", callId, (stats) => {
    const maya = (stats.browsers ?? []).find((b) => b.user === "agt_maya");
    return stats.telnyxReady && stats.hold === false && sameSet(stats.talk, ["agt_maya"]) &&
      maya?.socket != null && maya?.tab === newTabId ? stats : null;
  }, 20000);
  await until("new tab connected to the call", async () => {
    try {
      return await newTab.evaluate(() => {
        const text = (document.body?.innerText || "").replace(/\s+/g, " ");
        return /Connected/i.test(text) && /Inbound caller/.test(text);
      });
    } catch { return false; }
  }, 20000, 150);
  const oldChip = await until("old tab shows Another tab", async () => {
    try {
      const status = await pages.agent1.page.evaluate(
        () => document.querySelector("button.sp-chip")?.getAttribute("data-status") || "",
      );
      return status === "other-tab" ? status : null;
    } catch { return null; }
  }, 10000, 120);
  check("Use it here moves the call to the second tab and the first tab becomes Another tab",
    oldChip === "other-tab" &&
    sameSet(audible(moved, "@caller"), ["agt_maya"]) && sameSet(audible(moved, "agt_maya"), ["@caller"]),
    { oldChip, newTabId, oldTabId, talk: moved.talk, heard: sayAudible(moved) });
  await shotRole("agent1", "g-tab-used", { page: newTab, wait: 220 });

  // ---- Finish the first call from the second tab.
  await newTab.locator("section.callbar button.hangup").first().click();
  await waitState("first call ended", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === callId);
    return call && call.state === "ended" && call.ended_at ? call : null;
  }, 15000, 100);
  await until("new tab wrap-up form", async () => {
    try {
      return await newTab.evaluate(() => /Finish wrap-up/i.test(document.body?.innerText || ""));
    } catch { return false; }
  }, 15000, 150);
  await newTab.locator("form.notes label.pick", { hasText: "Resolved" }).first().click();
  await newTab.locator("form.notes button.primary").first().click();
  await waitState("Maya outcome saved from new tab", (state) => {
    const liveCall = (state.snapshot?.calls ?? []).some((c) => c.id === callId);
    const maya = state.snapshot?.agents?.find((a) => a.id === "agt_maya");
    return !liveCall && maya?.status === "Available" ? state : null;
  }, 15000, 120);
  const firstDone = await until("first finished call", async () => {
    const fin = await finishedState();
    const call = (fin.calls ?? []).find((c) => c.id === callId);
    return call?.disposition === "Resolved" ? call : null;
  }, 15000, 120);
  check("the first call finishes Resolved after the reload and tab move",
    firstDone.disposition === "Resolved", { id: firstDone.id, disposition: firstDone.disposition });

  // ---- Take the phone back in the first tab, then close the second tab.
  // Let the first tab see that the first call finished before taking the
  // phone back, so its takeover does not race a token request for the ended call.
  await waitIdle("agent1", "first tab sees the first call finished");
  await pages.agent1.page.locator("button.sp-chip").click();
  await pages.agent1.page.locator('section.sp-panel[aria-label="Phone setup"]').waitFor({ state: "visible", timeout: 10000 });
  const oldPanelText = await pages.agent1.page.evaluate(
    () => (document.querySelector('section.sp-panel[aria-label="Phone setup"]')?.innerText || "").replace(/\s+/g, " "),
  );
  check("the first tab offers Use it here while the second tab holds the phone",
    /Your phone is open in another tab/i.test(oldPanelText) && /Use it here/.test(oldPanelText),
    oldPanelText.slice(0, 240));
  await pages.agent1.page.locator('section.sp-panel[aria-label="Phone setup"] button.sp-action').click();
  await phoneReady("agent1");
  await newTab.close();
  check("the first tab takes the phone back and is Ready again", true);

  // ---- Second call: restart the app while a talk-first transfer to Luis is offered.
  await gotoPage("agent2", "#work", WORK_TITLE);
  await setStatus("agent2", "agt_luis", "Away");
  await gotoPage("agent1", "#work", WORK_TITLE);
  const phone2 = "+12028675432";
  const fake2 = inbound(phone2);
  const cc2 = fake2.call_control_id;
  await waitGather(cc2);
  pressDigits(cc2, "1");
  await waitState("second call offered to Maya", (state) => {
    const call = (state.snapshot?.calls ?? []).find(
      (c) => c.caller_number === phone2 && c.queue_id === "q_intake" && c.state === "agent_ringing",
    );
    return call && call.offered_agent_id === "agt_maya" ? call : null;
  }, 15000, 100);
  await waitUi("agent1", "second answer button", () => Boolean(document.querySelector("section.callbar button.answer")));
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
  await waitText("agent1", "Maya connected before transfer", /Connected/i);
  await clickRole("agent1", 'section.callbar button:has-text("Transfer")');
  await pages.agent1.page.locator('input[aria-label="Find a person or line"]').waitFor({ state: "visible", timeout: 10000 });
  await pages.agent1.page.locator("label.pick", { hasText: "Luis Ortega" }).first().click();
  await clickRole("agent1", 'section.callbar button:has-text("Talk first")');
  const offering = await waitState("transfer offering to Luis", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === callId2);
    return call && call.transfer && call.transfer.target?.id === "agt_luis" &&
      ["offering", "accepting"].includes(call.transfer.state) ? call : null;
  }, 15000, 100);
  check("transfer is offered to Luis before the restart",
    offering.state === "transferring" && offering.transfer.state === "offering",
    { state: offering.state, transfer: offering.transfer.state, target: offering.transfer.target });
  await waitUi("agent2", "transfer offer screen", () => {
    const txt = document.body?.innerText || "";
    const answer = document.querySelector("section.callbar button.answer");
    return /Transfer from Maya/.test(txt) && answer && /Answer/.test(answer.textContent || "");
  });
  const holdBefore = await waitRelay("relay hold during offer", callId2, (stats) =>
    stats.hold === true && sameSet(stats.talk, []) && sameSet(stats.consult, []),
  );
  check("caller is on hold while the transfer rings Luis", holdBefore.hold === true,
    { hold: holdBefore.hold, talk: holdBefore.talk, consult: holdBefore.consult });

  // ---- Stop and start the app in the middle of the transfer.
  await day.stopNext();
  const savedCall = day.readCenterRecord(`call:${callId2}`);
  check("the saved call keeps the transfer while the app is down",
    savedCall?.transfer?.target?.id === "agt_luis" && savedCall?.transfer?.state === "offering",
    { state: savedCall?.state ?? null, transfer: savedCall?.transfer?.state ?? null, target: savedCall?.transfer?.target?.id ?? null });
  note("offer timing before stop", {
    offered_at: offering.transfer.offered_at,
    expires_at: offering.transfer.expires_at,
    now: new Date().toISOString(),
  });
  const restarted2 = await day.startNext();
  ignoreRestartNoise();
  check("app restarted in the middle of the transfer", restarted2.ok === true, restarted2);
  // Next dev reloads open pages when its server restarts, so the relay
  // socket drops for a moment. The program treats a dropped owner as owner
  // lost: the offer to Luis is cancelled and the caller waits held for Maya.
  // Let the dev reload settle; Maya's page then rejoins on its own or shows
  // Back (return to call) when the browser needs a click before sound starts.
  // Confirm safe return, then run a fresh transfer to Luis after restart.
  await sleep(6000);
  ignoreRestartNoise();
  const isBack = async () => pages.agent1.page.evaluate(() => {
    const btn = Array.from(document.querySelectorAll("section.callbar button"))
      .find((b) => /^Back$/.test((b.textContent || "").trim()));
    const txt = document.body?.innerText || "";
    return Boolean(btn && /Waiting for your screen to come back|Reconnecting/i.test(txt));
  }).catch(() => false);
  const recoveredCall = async () => {
    const snap = await day.snapshot();
    return (snap.calls ?? []).find((c) => c.id === callId2 &&
      c.state === "bridged" && c.agent_id === "agt_maya" && !c.transfer && c.owner_lost_at == null) ?? null;
  };
  let recovered = await recoveredCall();
  if (!recovered) {
    const how = await until("Maya call recovers or offers Back after restart", async () => {
      const call = await recoveredCall();
      if (call) return "live";
      if (await isBack()) return "back";
      return null;
    }, 30000, 150);
    if (how === "back") {
      await pages.agent1.page.getByRole("button", { name: "Back", exact: true }).click();
    }
    recovered = await waitState("call recovered after restart", (state) => {
      const call = (state.snapshot?.calls ?? []).find((c) => c.id === callId2);
      return call && call.state === "bridged" && call.agent_id === "agt_maya" &&
        !call.transfer && call.owner_lost_at == null ? call : null;
    }, 30000, 150);
  }
  check("after the restart the offer was cancelled and the caller is back with Maya",
    recovered.state === "bridged" && recovered.agent_id === "agt_maya" &&
    !recovered.transfer && recovered.owner_lost_at == null,
    { state: recovered.state, agent: recovered.agent_id, transfer: recovered.transfer ?? null });
  const backLive = await waitRelay("relay caller back with Maya after restart", callId2, (stats) =>
    stats.hold === false && sameSet(stats.talk, ["agt_maya"]) && (stats.browsers ?? []).some(
      (b) => b.user === "agt_maya" && b.socket != null,
    ),
  );
  check("the caller and Maya hear each other again after the restart",
    sameSet(audible(backLive, "@caller"), ["agt_maya"]) &&
    sameSet(audible(backLive, "agt_maya"), ["@caller"]),
    { talk: backLive.talk, hold: backLive.hold, heard: sayAudible(backLive) });
  await day.waitTitle("agent1", WORK_TITLE, 30000);
  await waitText("agent1", "Maya connected after recovery", /Connected/i);
  await day.waitTitle("agent2", WORK_TITLE, 30000);
  await phoneReady("agent2");

  // A fresh transfer to Luis from the restarted app.
  await clickRole("agent1", 'section.callbar button:has-text("Transfer")');
  await pages.agent1.page.locator('input[aria-label="Find a person or line"]').waitFor({ state: "visible", timeout: 10000 });
  await pages.agent1.page.locator("label.pick", { hasText: "Luis Ortega" }).first().click();
  await clickRole("agent1", 'section.callbar button:has-text("Talk first")');
  await waitState("fresh transfer offering to Luis", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === callId2);
    return call && call.transfer && call.transfer.target?.id === "agt_luis" &&
      call.state === "transferring" && call.transfer.state === "offering" ? call : null;
  }, 15000, 100);
  await waitUi("agent2", "transfer offer screen after restart", () => {
    const txt = document.body?.innerText || "";
    const answer = document.querySelector("section.callbar button.answer");
    return /Transfer from Maya/.test(txt) && answer && /Answer/.test(answer.textContent || "");
  });
  const holdAfter = await waitRelay("relay hold for fresh offer after restart", callId2, (stats) =>
    stats.hold === true && sameSet(stats.talk, []) && sameSet(stats.consult, []),
  );
  check("the relay room puts the caller on hold for the fresh transfer",
    holdAfter.hold === true && sameSet(holdAfter.talk, []), { hold: holdAfter.hold, talk: holdAfter.talk });

  await clickRole("agent2", "section.callbar button.answer");
  const consulting = await waitState("transfer consulting after restart", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === callId2);
    return call && call.transfer && call.transfer.state === "consulting" ? call : null;
  }, 25000, 100);
  const consult = await waitRelay("relay consult after restart", callId2, (stats) =>
    sameSet(stats.consult, ["agt_maya", "agt_luis"]) && sameSet(stats.talk, []) && stats.hold === true,
  );
  check("Luis answers after the restart and private talk opens while the caller stays on hold",
    consulting.state === "transferring" && consult.hold === true &&
    sameSet(audible(consult, "@caller"), []) && sameSet(audible(consult, "agt_maya"), ["agt_luis"]) &&
    sameSet(audible(consult, "agt_luis"), ["agt_maya"]),
    { consult: consult.consult, talk: consult.talk, hold: consult.hold, heard: sayAudible(consult) });

  await waitText("agent1", "Maya private talk", /Private talk with Luis Ortega/i);
  await clickRole("agent1", 'section.callbar button:has-text("Send to Luis")');
  const handed = await waitState("handover done, Luis owns call", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === callId2);
    if (!call || call.transfer || call.agent_id !== "agt_luis" || call.state !== "bridged") return null;
    const mayaPart = (call.parts ?? []).find((p) => p.agent_id === "agt_maya");
    const luisPart = (call.parts ?? []).find((p) => p.agent_id === "agt_luis" && p.ended_at == null);
    return mayaPart?.ended_at && mayaPart.end_reason === "handed_off" && luisPart?.role === "owner" ? call : null;
  }, 20000, 100);
  const handedLive = await waitRelay("relay talk Luis only after restart", callId2, (stats) =>
    sameSet(stats.talk, ["agt_luis"]) && sameSet(stats.consult, []) && stats.hold === false,
  );
  check("after the restart the transfer completes and the caller hears Luis only",
    handed.agent_id === "agt_luis" &&
    sameSet(audible(handedLive, "@caller"), ["agt_luis"]) &&
    sameSet(audible(handedLive, "agt_luis"), ["@caller"]),
    { owner: handed.agent_id, talk: handedLive.talk, heard: sayAudible(handedLive) });

  await waitText("agent1", "Maya wrap-up", /Finish wrap-up/i);
  await pages.agent1.page.locator("form.notes label.pick", { hasText: "Transferred" }).first().click();
  await clickRole("agent1", "form.notes button.primary");
  await waitState("Maya outcome saved after restart", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === callId2);
    const part = (call?.parts ?? []).find((p) => p.agent_id === "agt_maya");
    const maya = state.snapshot?.agents?.find((a) => a.id === "agt_maya");
    return part?.outcome === "Transferred" && maya?.status === "Available" ? call : null;
  }, 15000, 120);
  await waitText("agent2", "Luis connected after restart", /Connected/i);
  await shotRole("agent2", "g-transfer-restart", { wait: 220 });

  for (const role of ["admin", "supervisor"]) {
    try {
      await gotoPage(role, "#operations", "Supervisor");
    } catch (err) {
      note(`debug ${role} gotoPage failed`, await pages[role].page.evaluate(() => ({
        title: document.title,
        href: location.href,
        ready: document.readyState,
        text: (document.body?.innerText || "").replace(/\s+/g, " ").slice(0, 600),
        lines: Array.from(document.querySelectorAll("main, nav, h1")).map((el) => (el.innerText || "").replace(/\s+/g, " ").slice(0, 120)),
      })).catch((e) => ({ evalError: String(e) })));
      note(`debug ${role} errs`, pages[role].errs);
      throw err;
    }
    const maya = await waitStaff(role, "Maya Chen", (r) => /Available/.test(r), "Maya Available after restart");
    const luis = await waitStaff(role, "Luis Ortega", (r) => /Busy/.test(r) && /Inbound caller/.test(r), "Luis owner after restart");
    check(`${role} window shows Maya free and Luis on the transferred call`,
      /Available/.test(maya) && /Busy/.test(luis), { maya, luis });
  }

  await gotoPage("agent2", "#work", WORK_TITLE);
  await clickRole("agent2", "section.callbar button.hangup");
  await waitState("second call ended by Luis", (state) => {
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === callId2);
    return call && call.state === "ended" && call.ended_at ? call : null;
  }, 15000, 100);
  await waitUi("agent2", "Luis wrap-up", () => /Finish wrap-up/i.test(document.body?.innerText || ""));
  await pages.agent2.page.locator("form.notes label.pick", { hasText: "Resolved" }).first().click();
  await clickRole("agent2", "form.notes button.primary");
  await waitState("Luis outcome saved", (state) => {
    const liveCall = (state.snapshot?.calls ?? []).some((c) => c.id === callId2);
    const luis = state.snapshot?.agents?.find((a) => a.id === "agt_luis");
    return !liveCall && luis?.status === "Available" ? state : null;
  }, 15000, 120);
  const finalCall = await until("finished transferred call", async () => {
    const fin = await finishedState();
    const call = (fin.calls ?? []).find((c) => c.id === callId2);
    const mayaPart = (call?.parts ?? []).find((p) => p.agent_id === "agt_maya");
    const luisPart = (call?.parts ?? []).find((p) => p.agent_id === "agt_luis");
    return call && call.disposition === "Resolved" && mayaPart?.outcome === "Transferred" &&
      luisPart?.outcome === "Resolved" ? call : null;
  }, 15000, 120);
  check("the transferred call finishes Resolved with Maya Transferred and Luis Resolved",
    finalCall.disposition === "Resolved" &&
    finalCall.parts.find((p) => p.agent_id === "agt_maya")?.outcome === "Transferred" &&
    finalCall.parts.find((p) => p.agent_id === "agt_luis")?.outcome === "Resolved",
    { disposition: finalCall.disposition, parts: finalCall.parts.map((p) => ({ agent: p.agent_id, outcome: p.outcome })) });

  for (const role of ["admin", "supervisor", "agent1", "agent2"]) {
    await gotoPage(role, "#history", "History");
    const row = await until(`${role} history row`, async () => {
      const text = await pages[role].page.evaluate((id) => {
        const rows = Array.from(document.querySelectorAll("details.record"));
        const hit = rows.find((r) => (r.textContent || "").includes(id));
        return hit ? (hit.textContent || "").replace(/\s+/g, " ").trim() : null;
      }, callId2);
      return text && /Inbound caller/.test(text) && /Luis Ortega/.test(text) && /Resolved/.test(text) ? text : null;
    }, 15000, 200);
    check(`${role} window history shows the transferred call with Luis and Resolved`,
      /Inbound caller/.test(row) && /Luis Ortega/.test(row) && /Resolved/.test(row), row.slice(0, 300));
  }

  note("lock, reload, second tab and transfer restart", { callId, callId2, oldTabId, newTabId });
  expectAudit.push(
    { action: "call.answer", userId: "person_maya" },
    { action: "call.hangup", userId: "person_maya" },
    { action: "call.dispose", userId: "person_maya" },
    { action: "call.start", userId: "person_maya" },
    { action: "call.answer", userId: "person_luis" },
    { action: "call.sendNow", userId: "person_maya" },
    { action: "call.saveOutcome", userId: "person_maya" },
    { action: "call.hangUp", userId: "person_luis" },
    { action: "call.saveOutcome", userId: "person_luis" },
  );
  await sleep(150);
}
