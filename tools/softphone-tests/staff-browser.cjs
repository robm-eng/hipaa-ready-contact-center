// One headless Chrome per staff person, with a recorded fake microphone and a
// page tap that records what the speaker would play. Drives the real page
// buttons the same way a staff person would in local (fixture or real app) and
// live modes.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const {
  STAFF,
  OPERATOR_PASSWORD_FILE,
  COPY,
  findPlaywright,
  findChrome,
  sleep,
} = require("./config.cjs");
const voices = require("./voices.cjs");
const people = require("./people.cjs");

const TAP_PATH = path.join(__dirname, "browser-tap.cjs");
const DELAY_MIC_PATH = path.join(__dirname, "delay-mic.cjs");

function blockMicScript() {
  return `(() => {
    try {
      const fail = () => Promise.reject(Object.assign(new Error("Permission denied"), { name: "NotAllowedError" }));
      if (navigator.mediaDevices) {
        try { Object.defineProperty(navigator.mediaDevices, "getUserMedia", { value: fail, configurable: true }); } catch {}
        try { navigator.mediaDevices.getUserMedia = fail; } catch {}
      }
    } catch {}
  })();`;
}

function decodePlayback(list) {
  const out = [];
  for (const c of list || []) {
    try {
      const buf = Buffer.from(c.b64, "base64");
      const n = Math.floor(buf.length / 2);
      const samples = new Float32Array(n);
      for (let i = 0; i < n; i++) samples[i] = buf.readInt16LE(i * 2) / 32768;
      out.push({ t: c.t, rate: c.rate, samples });
    } catch {}
  }
  return out;
}

async function launchStaff({
  staff: staffKey,
  appUrl,
  blockMic = false,
  headless = true,
  viewport = { width: 1280, height: 900 },
  autoLogin = true,
  username,
  password,
  live = false,
  copy = false,
  allowAutoplay = true,
  micWavPath = null,
  delayMic = null,
} = {}) {
  let info = STAFF[staffKey];
  if (!info) throw new Error("Unknown staff " + staffKey);
  const isCopy = Boolean(copy || COPY);
  const peopleFileLive = people.shouldUsePeopleFile({ live, copy: isCopy });
  let copyCreds = null;
  if (isCopy) {
    copyCreds = require("./live/copy-people.cjs").staffCredentials(staffKey);
    if (!copyCreds) throw new Error("copy staff logins missing; run node tools/softphone-tests/live/copy-people.cjs first");
  }
  const voiceName = info.voice ? (live ? info.voice + "_live" : info.voice) : null;
  const micWav = micWavPath || (!delayMic && voiceName ? voices.ensureVoice(voiceName) : null);
  const { chromium } = findPlaywright();
  const args = [
    "--use-fake-ui-for-media-stream",
    "--use-fake-device-for-media-stream",
    ...(allowAutoplay ? ["--autoplay-policy=no-user-gesture-required"] : []),
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--disable-backgrounding-occluded-windows",
  ];
  if (micWav) args.push(`--use-file-for-fake-audio-capture=${micWav}`);
  const browser = await chromium.launch({ headless, executablePath: findChrome(), args });
  const context = await browser.newContext({
    viewport,
    permissions: blockMic ? [] : ["microphone"],
  });
  await context.addInitScript({ path: TAP_PATH });
  if (delayMic) {
    const src = fs.readFileSync(DELAY_MIC_PATH, "utf8");
    await context.addInitScript({
      content: `window.__delayMicConfig = ${JSON.stringify(delayMic)};\n${src}`,
    });
  }
  if (blockMic) await context.addInitScript(blockMicScript());
  const page = await context.newPage();

  const staff = {
    key: staffKey,
    info,
    browser,
    context,
    page,
    chunks: [],
    wsLog: [],
    sentFrames: [],
    delayLog: [],
    consoleErrors: [],
    // Every Call/Answer/etc. request this page sent, with the site's answer.
    posts: [],
    pageErrors: [],
    async drain() {
      try {
        const [rec, ws, sent] = await Promise.all([
          page.evaluate(() => (typeof window.__spRecTake === "function" ? window.__spRecTake() : [])),
          page.evaluate(() => (typeof window.__spWsTake === "function" ? window.__spWsTake() : [])),
          page.evaluate(() => (typeof window.__spWsSentTake === "function" ? window.__spWsSentTake() : [])),
        ]);
        if (Array.isArray(rec) && rec.length) staff.chunks.push(...decodePlayback(rec));
        if (Array.isArray(ws) && ws.length) staff.wsLog.push(...ws);
        if (Array.isArray(sent) && sent.length) staff.sentFrames.push(...sent);
      } catch {}
      return { chunks: staff.chunks, wsLog: staff.wsLog, sentFrames: staff.sentFrames };
    },
    async drainDelay() {
      try {
        const rows = await page.evaluate(() => (typeof window.__delayMicTake === "function" ? window.__delayMicTake() : []));
        if (Array.isArray(rows) && rows.length) staff.delayLog.push(...rows);
      } catch {}
      return staff.delayLog;
    },
    async text() {
      try {
        return await page.locator("body").innerText();
      } catch {
        return "";
      }
    },
    async ping(timeoutMs = 3000) {
      try {
        return await page.evaluate((ms) => (typeof window.__spPing === "function" ? window.__spPing(ms) : null), timeoutMs);
      } catch {
        return null;
      }
    },
    async login() {
      await page.goto(appUrl, { waitUntil: "domcontentloaded" });
      const userSel = 'input[autocomplete="username"], input[aria-label="Username" i], input[name="username"], #login-username';
      const passSel = 'input[type="password"]';
      const availability = page.locator('select[aria-label="Availability" i]').first();
      const passField = page.locator(passSel).first();
      // The real app may show a login page or (local dev without a password)
      // go straight to the workspace.
      const waitUntil = Date.now() + 20000;
      while (Date.now() < waitUntil) {
        if (await passField.isVisible().catch(() => false)) break;
        if (await availability.isVisible().catch(() => false)) break;
        await sleep(100);
      }
      if (await passField.isVisible().catch(() => false)) {
        const userField = page.locator(userSel).first();
        if ((await userField.count()) > 0 && (await userField.isVisible().catch(() => false))) {
          if (peopleFileLive) {
            // Live person login from SOFTPHONE_PEOPLE_FILE (outside repo, mode
            // 600). Values are never printed; agentId/name come from the file
            // because live staff ids and names may differ.
            const livePerson = people.loadPeopleFile({ staffKey });
            info = people.effectiveStaffInfo(staffKey, info, livePerson);
            staff.info = info;
            await userField.fill(livePerson.username);
            await passField.fill(livePerson.password);
          } else {
            await userField.fill(isCopy ? copyCreds.username : username || info.username);
            await passField.fill(isCopy ? copyCreds.password : password || process.env.SOFTPHONE_LOCAL_PASSWORD || "local-test-password");
          }
        } else {
          if (isCopy) throw new Error("copy sign-in needs a person username and password (no operator login)");
          // Operator gate login (live app before softphone user accounts exist).
          let opPass = password || process.env.SOFTPHONE_OPERATOR_PASSWORD || "";
          if (!opPass) {
            if (!fs.existsSync(OPERATOR_PASSWORD_FILE)) throw new Error("operator password file missing");
            opPass = fs.readFileSync(OPERATOR_PASSWORD_FILE, "utf8").trim();
          }
          await passField.fill(opPass);
        }
        await page
          .getByRole("button", { name: /^(sign in|log in|login|continue)$/i })
          .first()
          .click();
      }
      await availability.waitFor({ state: "visible", timeout: 25000 });
      // Real app "working as" picker: the shared operator login names the
      // staff person it acts for (presence and relay token use this id).
      const agentSel = page.locator('select[aria-label="Agent" i]').first();
      if ((await agentSel.count()) > 0 && (await agentSel.isVisible().catch(() => false))) {
        if (isCopy) {
          const now = await agentSel.inputValue().catch(() => "");
          if (now !== info.agentId) throw new Error(`signed in as ${now || "nobody"} instead of ${info.agentId}`);
        } else {
        const expectedLabel = peopleFileLive ? "the person from the people file" : info.agentId;
        // A new window opens as anyone with an unfinished wrap-up and locks
        // the picker, so finish that first. Never go on as the wrong person.
        for (let attempt = 0; attempt < 6; attempt += 1) {
          if ((await agentSel.inputValue().catch(() => "")) === info.agentId) break;
          if (await agentSel.isDisabled().catch(() => false)) {
            await staff.clearLeftoverWrapUp().catch(() => false);
            await sleep(2500);
          }
          await agentSel.selectOption(info.agentId, { timeout: 5000 }).catch(() => {});
          await sleep(500);
        }
        const now = await agentSel.inputValue().catch(() => "");
        if (now !== info.agentId) throw new Error(`signed in as ${now || "nobody"} instead of ${expectedLabel}`);
        }
      }
    },
    async enableMic({ timeoutMs = 12000 } = {}) {
      const chip = page.locator(".sp-chip").first();
      const realApp = (await chip.count()) > 0;
      if (realApp) {
        // Real app: the header phone chip opens the panel; the panel action is
        // "Start phone" (or "Try again" after a blocked camera/mic prompt).
        const status = await chip.getAttribute("data-status").catch(() => null);
        if (status === "idle" || status === "mic-blocked" || status === "no-mic" || status === "other-tab") {
          if ((await page.locator(".sp-panel").count()) === 0) {
            await chip.click().catch(() => {});
            await sleep(150);
          }
          const action = page.locator(".sp-panel button.sp-action").first();
          if ((await action.count()) > 0) await action.click().catch(() => {});
        }
      } else {
        const btn = page
          .getByRole("button", { name: /turn on (your )?microphone|enable (your )?microphone|turn microphone on|allow microphone/i })
          .first();
        if ((await btn.count()) > 0 && (await btn.isVisible().catch(() => false))) {
          await btn.click().catch(() => {});
        } else {
          // Real app may ask the browser on first click elsewhere; try the mic-status control.
          const alt = page.getByRole("button", { name: /microphone/i }).first();
          if ((await alt.count()) > 0 && (await alt.isVisible().catch(() => false))) {
            await alt.click().catch(() => {});
          }
        }
      }
      const deadline = Date.now() + timeoutMs;
      let lastTakeoverAt = 0;
      while (Date.now() < deadline) {
        if (realApp) {
          const status = await chip.getAttribute("data-status").catch(() => null);
          if (status === "ready" || status === "connected") {
            if (live) await sleep(5000);
            return { ready: true };
          }
          if (status === "other-tab" && Date.now() - lastTakeoverAt > 2500) {
            // Another (often just-closed) tab still owns presence for this
            // person: open the panel if needed and press "Use it here".
            lastTakeoverAt = Date.now();
            if ((await page.locator(".sp-panel").count()) === 0) {
              await chip.click().catch(() => {});
              await sleep(250);
            }
            const takeOver = page.locator(".sp-panel button.sp-action").first();
            if ((await takeOver.count()) > 0) await takeOver.click().catch(() => {});
            await sleep(500);
            continue;
          }
          if (status === "mic-blocked") return { ready: false, blocked: true };
          if (status === "no-mic") return { ready: false, noMic: true };
        }
        const body = await staff.text();
        if (/microphone ready|microphone is on|microphone is working|Ready for calls/i.test(body)) {
          if (live) await sleep(5000);
          return { ready: true };
        }
        if (/microphone is blocked|microphone access is blocked|microphone blocked|access to the microphone is blocked/i.test(body)) {
          return { ready: false, blocked: true };
        }
        await sleep(150);
      }
      let detail = "";
      try {
        const chipNow = page.locator(".sp-chip").first();
        const st = (await chipNow.count()) ? await chipNow.getAttribute("data-status") : null;
        detail = "chip=" + st + " panel=" + (await page.locator(".sp-panel").innerText().catch(() => "")).slice(0, 300);
      } catch {}
      console.error("[enableMic timeout] " + detail);
      return { ready: false, timeout: true, detail };
    },
    async workingAs() {
      return page.locator('select[aria-label="Agent" i]').first().inputValue({ timeout: 1500 }).catch(() => null);
    },
    async setAvailability(status) {
      await page.locator('select[aria-label="Availability" i]').first().selectOption(status);
      await sleep(120);
    },
    answerButton() {
      return page.getByRole("button", { name: /^Answer$/ }).first();
    },
    declineButton() {
      return page.getByRole("button", { name: /^Decline$/ }).first();
    },
    hangupButton() {
      return page.getByRole("button", { name: /^Hang up$/ }).first();
    },
    async offerVisible() {
      try {
        return await staff.answerButton().isVisible();
      } catch {
        return false;
      }
    },
    async waitForOffer({ timeoutMs = 15000 } = {}) {
      await staff.answerButton().waitFor({ state: "visible", timeout: timeoutMs });
      return true;
    },
    async answer() {
      await staff.answerButton().waitFor({ state: "visible", timeout: 10000 });
      await staff.answerButton().click();
      await sleep(100);
    },
    async decline() {
      await staff.declineButton().waitFor({ state: "visible", timeout: 10000 });
      await staff.declineButton().click();
      await sleep(100);
    },
    async hangUp() {
      const btn = staff.hangupButton();
      await btn.waitFor({ state: "visible", timeout: 12000 });
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        if (await btn.isEnabled().catch(() => false)) break;
        await sleep(80);
      }
      await btn.click();
      await sleep(100);
    },
    async dial(number) {
      const input = page.getByLabel(/Phone number or contact|Contact or phone number/i).first();
      await input.waitFor({ state: "visible", timeout: 10000 });
      await input.fill(number);
      const callBtn = page.getByRole("button", { name: /^Call(?! back)\b/ }).first();
      await callBtn.click();
      await sleep(100);
    },
    // Press-test helpers: type the number, wait until the real button is enabled,
    // then click it separately so two staff can press about 0.1 s apart.
    async prepareDial(number) {
      const input = page.getByLabel(/Phone number or contact|Contact or phone number/i).first();
      await input.waitFor({ state: "visible", timeout: 10000 });
      await input.fill(number);
      const callBtn = page.getByRole("button", { name: /^Call(?! back)\b/ }).first();
      await callBtn.waitFor({ state: "visible", timeout: 10000 });
      return true;
    },
    async callEnabled() {
      const callBtn = page.getByRole("button", { name: /^Call(?! back)\b/ }).first();
      return callBtn.isEnabled().catch(() => false);
    },
    async clickCall() {
      const callBtn = page.getByRole("button", { name: /^Call(?! back)\b/ }).first();
      const at = Date.now();
      await callBtn.click();
      return at;
    },
    // What this person sees and what the site answered, for failure reports.
    async whatHappened(sinceMs = 0) {
      const alert = await page.locator(".call-error, [role=alert]").allInnerTexts().catch(() => []);
      const chip = await page.locator(".sp-chip").first().getAttribute("data-status", { timeout: 1000 }).catch(() => null);
      const posts = staff.posts.filter((p) => p.at >= sinceMs).map((p) => `${p.action || p.path}:${p.status}${p.code ? "(" + p.code + ")" : ""}:${p.ms}ms`);
      return `as=${await staff.workingAs()} page=${JSON.stringify(alert.join(" | ").slice(0, 160))} phone=${chip} posts=[${posts.join(", ")}] errors=${staff.pageErrors.length}`;
    },
    async clearLeftoverWrapUp() {
      const btn = page.getByRole("button", { name: /^Finish wrap-up$/ }).first();
      if (!(await btn.isVisible().catch(() => false))) return false;
      await staff.finishWrapUp({ outcome: "Resolved", notes: "Test clean-up after an interrupted group. Fictional data only." });
      return true;
    },
    async waitForWrapUp({ timeoutMs = 12000 } = {}) {
      await page
        .getByRole("button", { name: /^Finish wrap-up$/ })
        .first()
        .waitFor({ state: "visible", timeout: timeoutMs });
      return true;
    },
    async finishWrapUp({ outcome = "Resolved", notes = "Local test call. No real patient data." } = {}) {
      const finish = page.getByRole("button", { name: /^Finish wrap-up$/ }).first();
      await finish.waitFor({ state: "visible", timeout: 12000 });
      const radio = page.getByRole("radio", { name: new RegExp(`^${outcome}$`, "i") }).first();
      await radio.check({ force: true }).catch(async () => {
        await radio.click();
      });
      const notesBox = page.locator('textarea[placeholder="Write what you discussed"]').first();
      if ((await notesBox.count()) > 0) await notesBox.fill(notes).catch(() => {});
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        if (await finish.isEnabled().catch(() => false)) break;
        await sleep(80);
      }
      await finish.click();
      await sleep(150);
    },
    async close() {
      try {
        if (page && !page.isClosed()) {
          // Hosted SQL writes take ~1-3 s each and the release must commit
          // before the page closes (keepalive fetches die with the browser).
          // Retry until the server acknowledges ready:false.
          await Promise.race([
            page.evaluate(async (agentId) => {
              const tab = sessionStorage.getItem("cc-softphone-tab") || "";
              for (let attempt = 0; attempt < 3; attempt += 1) {
                try {
                  const res = await fetch("/api/softphone/presence", {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({ tab, agentId, ready: false, mic: "granted" }),
                  });
                  if (res.ok) return true;
                } catch {}
                await new Promise((r) => setTimeout(r, 800));
              }
              return false;
            }, staff.info.agentId),
            sleep(25000),
          ]).catch(() => {});
        }
      } catch {}
      // Neither step may hold up the test: Chrome sometimes never answers.
      await Promise.race([staff.drain().catch(() => {}), sleep(4000)]);
      const closed = await Promise.race([
        browser.close().then(() => true, () => true),
        sleep(8000).then(() => false),
      ]);
      if (!closed) {
        console.log(`  note: ${staffKey} browser did not close in 8 s; it ends with this process`);
      }
    },
  };

  page.on("console", (msg) => {
    if (msg.type() === "error") staff.consoleErrors.push(String(msg.text() || "").slice(0, 300));
  });
  page.on("request", (req) => {
    const u = new URL(req.url());
    if (req.method() !== "POST" || !/^\/api\/(calls|agent)/.test(u.pathname)) return;
    let action = "";
    try {
      action = JSON.parse(req.postData() || "{}").action || "";
    } catch {}
    const row = { at: Date.now(), path: u.pathname.slice(0, 40), action, status: null, code: null, ms: null };
    staff.posts.push(row);
    req.response().then(
      async (res) => {
        row.status = res?.status() ?? "none";
        row.ms = Date.now() - row.at;
        if (res && !res.ok()) {
          const body = await res.json().catch(() => ({}));
          row.code = String(body.code || body.error || "").slice(0, 120);
        }
      },
      () => {
        row.status = "failed";
      },
    );
  });
  page.on("pageerror", (err) => {
    staff.pageErrors.push(String(err?.message || err).slice(0, 300));
  });
  if (process.env.SOFTPHONE_DEBUG_NAV === "1") {
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame()) console.error(`[nav ${staffKey}] ${frame.url()} @${Date.now()}`);
    });
    page.on("console", (msg) => {
      const text = String(msg.text() || "");
      if (/fast refresh|hmr|reload|webpack|compiled|\[next\]/i.test(text)) {
        console.error(`[console ${staffKey}] ${msg.type()} ${text.replace(/\s+/g, " ").slice(0, 180)}`);
      }
    });
    page.on("request", (req) => {
      const u = new URL(req.url());
      if (req.method() === "GET" && u.pathname === "/") {
        console.error(`[doc ${staffKey}] GET / @${Date.now()}`);
      }
      if (u.pathname.startsWith("/api/softphone/")) {
        console.error(`[req ${staffKey}] ${req.method()} ${u.pathname} @${Date.now()} ${String(req.postData() || "").slice(0, 180)}`);
      }
    });
    page.on("response", (res) => {
      const u = new URL(res.url());
      if (u.pathname.startsWith("/api/softphone/")) {
        console.error(`[res ${staffKey}] ${res.status()} ${u.pathname} @${Date.now()}`);
      }
    });
  }

  if (autoLogin) {
    await staff.login();
  }
  return staff;
}

module.exports = { launchStaff, decodePlayback, blockMicScript, TAP_PATH };
