"use strict";
// Repeats the live case of a Call press that did nothing: staff just signed in,
// everyone is Available, both staff have the number typed and their Call button
// enabled, then they press Call about 0.1 s apart.
// Records pointer/click/submit/button state, every /api state/calls/agent/
// presence request with its time and status, and the visible error text.
// PRESS_STATE_FAULT=abort|delay20 holds the next /api/state read for luis in
// flight across the press and then fails it / lets it finish 20 s later.
const { runTest } = require("../scenario.cjs");
const config = require("../config.cjs");
const ROUNDS = Number(process.env.PRESS_ROUNDS || 10);
const FAULT = process.env.PRESS_STATE_FAULT || "";
const HOLD_CALL = process.env.PRESS_HOLD_CALL || "";
const ALL4 = process.env.PRESS_ALL4 === "1";
const DIAL_KEYS = ALL4 ? ["maya", "luis", "priya", "owen"] : ["luis", "owen"];
const KEYS = ["maya", "luis", "priya", "owen"];
const watch = () => {
  if (window.__press) return;
  window.__press = [];
  window.__api = [];
  const note = (kind, extra) => window.__press.push({ at: Date.now(), kind, ...extra });
  const info = () => {
    const b = [...document.querySelectorAll("button.primary")].find((x) => /^Call\b/.test(x.textContent));
    return { found: !!b, disabled: b ? b.disabled : null, text: b ? b.textContent.slice(0, 24) : null };
  };
  window.addEventListener("pointerdown", (e) => note("pointerdown", { on: e.target.tagName, ...info() }), true);
  window.addEventListener("click", (e) => note("click", { on: e.target.tagName, ...info() }), true);
  window.addEventListener("submit", () => note("submit", info()), true);
  let last = "";
  new MutationObserver(() => {
    const s = JSON.stringify(info());
    if (s !== last) { last = s; note("button", JSON.parse(s)); }
  }).observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ["disabled"], characterData: true });
  const origFetch = window.fetch.bind(window);
  window.fetch = async (...args) => {
    const raw = typeof args[0] === "string" ? args[0] : (args[0] && args[0].url) || "";
    if (!/\/api\/(state|calls|agent|softphone\/presence)(?:\?|$|\/)/.test(raw)) return origFetch(...args);
    let pathName = raw;
    try { pathName = new URL(raw, location.href).pathname; } catch {}
    const row = { at: Date.now(), method: (args[1] && args[1].method) || "GET", path: pathName, status: null, ms: null, body: "" };
    window.__api.push(row);
    try {
      const res = await origFetch(...args);
      row.status = res.status;
      row.ms = Date.now() - row.at;
      if (!res.ok) {
        const text = await res.clone().text().catch(() => "");
        row.body = text.slice(0, 100);
      }
      return res;
    } catch (e) {
      row.status = "failed";
      row.ms = Date.now() - row.at;
      row.body = String((e && e.message) || e).slice(0, 80);
      throw e;
    }
  };
};
const apiText = async (staff, since) => {
  const rows = await staff.page.evaluate(() => window.__api || []).catch(() => []);
  return rows
    .filter((r) => r.at >= since - 1500)
    .map((r) => `${r.at - since}:${r.method} ${r.path} ${r.status == null ? "pending" : r.status}${r.ms != null ? ":" + r.ms + "ms" : ""}${r.body ? " " + r.body : ""}`)
    .join("; ");
};
const alertText = async (staff) => {
  const alert = await staff.page.locator(".call-error, [role=alert]").allInnerTexts().catch(() => []);
  return alert.join(" | ").slice(0, 160);
};
runTest({
  id: "press",
  maxSeconds: 180 + 240 * ROUNDS,
  async run(ctx) {
    let missed = 0;
    const faults = [];
    for (let n = 1; n <= ROUNDS; n += 1) {
      const staff = {};
      try {
        await Promise.all(KEYS.map(async (k) => { staff[k] = await ctx.launchStaff(k); await staff[k].page.evaluate(watch); }));
        // The local app's test run caps at 30 calls (15 rounds). Start a fresh
        // run when the cap is reached so 20+ rounds (40+ presses) stay valid.
        if (ctx.local) {
          try {
            const st0 = await ctx.appState(staff.maya);
            const tr = st0.testRun || (st0.snapshot && st0.snapshot.testRun);
            if (tr && tr.active && Number(tr.callsUsed) >= Number(tr.maxCalls)) {
              const pw = process.env.SOFTPHONE_TEST_OPERATOR_PASSWORD || process.env.SOFTPHONE_LOCAL_PASSWORD || "local-test-password";
              const login = await fetch(ctx.appUrl + "/__login", {
                method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
                body: "password=" + encodeURIComponent(pw), redirect: "manual",
              });
              const raw = typeof login.headers.getSetCookie === "function" ? login.headers.getSetCookie() : [login.headers.get("set-cookie") || ""];
              const cookie = raw.map((c) => String(c || "").split(";")[0]).filter(Boolean).join("; ");
              const post = (body) => fetch(ctx.appUrl + "/api/test-run", {
                method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body),
              });
              const stop = await post({ action: "stop" });
              const start = await post({ action: "start", minutes: 120, maxCalls: 30 });
              ctx.note(`round ${n}: test run refreshed used=${tr.callsUsed}/${tr.maxCalls} login=${login.status} stop=${stop.status} start=${start.status}`);
            }
          } catch (e) {
            ctx.note(`round ${n}: test run refresh failed ${String(e && e.message || e).slice(0, 120)}`);
          }
        }
        await Promise.all(KEYS.map((k) => staff[k].enableMic({ timeoutMs: 20000 })));
        const state = () => ctx.appState(staff.maya);
        const agents = async () => { const s = await state(); return (s.snapshot || s).agents; };
        await staff.owen.setAvailability("Available");
        await ctx.waitFor(async () => (await agents()).filter((a) => KEYS.some((k) => config.STAFF[k].agentId === a.id)).every((a) => a.status === "Available"),
          { timeoutMs: 25000, intervalMs: 150, label: "all Available" });
        for (const k of DIAL_KEYS) await staff[k].prepareDial(config.CALLER_FROM);
        const enabledAt = {};
        await ctx.waitFor(async () => {
          for (const k of DIAL_KEYS) {
            if (!(await staff[k].callEnabled())) return false;
            if (!enabledAt[k]) enabledAt[k] = Date.now();
          }
          return true;
        }, { timeoutMs: 40000, intervalMs: 40, label: "both Call buttons enabled" });
        // Optional fault: hold luis's next /api/state read in flight across the press.
        let releaseFault = null;
        let interceptHit = null;
        if (FAULT && (n === 1 || n === 2)) {
          let armed = true;
          let hitResolve;
          const hit = new Promise((r) => { hitResolve = r; });
          let releaseResolve;
          const gate = new Promise((r) => { releaseResolve = r; });
          releaseFault = releaseResolve;
          await staff.luis.page.route("**/api/state*", async (route) => {
            if (!armed) return route.continue().catch(() => {});
            armed = false;
            interceptHit = Date.now();
            hitResolve(interceptHit);
            await gate;
            if (FAULT.startsWith("abort")) return route.abort("failed").catch(() => {});
            return route.continue().catch(() => {});
          });
          await Promise.race([hit, config.sleep(6000)]);
          faults.push(`round ${n}: luis /api/state intercepted=${interceptHit ? interceptHit - Date.now() : "timeout"} fault=${FAULT}`);
        }
        // Optional variant: drop Luis's POST /api/calls and hold it 30 s (the
        // page's own request timeout in useDesk.js request()).
        let callHold = null;
        if (HOLD_CALL && n === 1) {
          let hitResolve;
          const hit = new Promise((r) => { hitResolve = r; });
          let releaseResolve;
          const gate = new Promise((r) => { releaseResolve = r; });
          callHold = { hit: false, release: releaseResolve };
          await staff.luis.page.route("**/api/calls*", async (route) => {
            callHold.hit = true;
            hitResolve();
            await gate;
            return route.abort("failed").catch(() => {});
          });
        }
        if (releaseFault && FAULT === "abort-pre") { releaseFault(); releaseFault = null; await config.sleep(150); }
        const at = Date.now();
        const errs = {};
        const clickAt = {};
        const pressPromises = [];
        for (const k of DIAL_KEYS) {
          pressPromises.push(staff[k].clickCall().then((t) => { clickAt[k] = t; }).catch((e) => { errs[k] = String(e.message).slice(0, 160); }));
          await config.sleep(ALL4 ? 30 : 100);
        }
        await Promise.all(pressPromises);
        if (callHold) {
          await Promise.race([new Promise((r) => { callHold.hit ? r() : setTimeout(r, 4000); }), config.sleep(4000)]);
          let backAt = null;
          while (Date.now() - at < 38000) {
            if (await staff.luis.callEnabled()) { backAt = Date.now() - at; break; }
            await config.sleep(200);
          }
          callHold.release();
          ctx.note(`round ${n}: hold-call luis POST held hit=${callHold.hit} buttonBackAt=${backAt == null ? "never" : backAt + "ms"} alert=${JSON.stringify(await alertText(staff.luis))}`);
        }
        if (releaseFault) {
          if (FAULT === "delay20") await config.sleep(20000);
          releaseFault();
        }
        await config.sleep(600);
        const early = { luis: await alertText(staff.luis), owen: await alertText(staff.owen) };
        await config.sleep(ALL4 ? 11400 : 8400);
        const s = await state();
        for (const k of DIAL_KEYS) {
          const call = (s.snapshot || s).calls.find((c) => c.direction === "outbound" && c.agent_id === config.STAFF[k].agentId && Date.parse(c.created_at) >= at - 1000);
          if (!call) missed += 1;
          const log = (await staff[k].page.evaluate(() => window.__press || []).catch(() => [])).filter((p) => p.at >= at - 1500).map((p) => `${p.at - at}:${p.kind}${p.disabled ? "(off)" : ""}`);
          const api = await apiText(staff[k], at);
          ctx.check(Boolean(call), `round ${n} ${k}: a press starts a call`,
            `enabledAt=${enabledAt[k] - at} clickedAt=${clickAt[k] ? clickAt[k] - at : "none"} created=${call ? call.created_at : "none"} err=${errs[k] || ""} earlyAlert=${JSON.stringify(early[k] || "")} ${await staff[k].whatHappened(at)} api=[${api}] log=${log.join(" ")}`);
        }
        if (FAULT && interceptHit) await staff.luis.page.unroute("**/api/state*").catch(() => {});
        for (const k of DIAL_KEYS) {
          await staff[k].hangupButton().click({ timeout: 4000 }).catch(() => {});
          await staff[k].waitForWrapUp({ timeoutMs: 15000 }).then(() => staff[k].finishWrapUp({})).catch(() => {});
        }
        await config.sleep(2500);
        await staff.owen.setAvailability("Away").catch(() => {});
        await config.sleep(1500);
      } catch (error) {
        ctx.note(`round ${n} harness: ${String(error.message || error).slice(0, 200)}`);
      } finally {
        await Promise.all(Object.values(staff).map((x) => x.close().catch(() => {})));
      }
    }
    for (const f of faults) ctx.note(f);
    ctx.note(`missed presses ${missed} of ${ROUNDS * DIAL_KEYS.length}${FAULT ? " fault=" + FAULT : ""}${HOLD_CALL ? " holdcall=1" : ""}${ALL4 ? " all4=1" : ""}`);
  },
});
