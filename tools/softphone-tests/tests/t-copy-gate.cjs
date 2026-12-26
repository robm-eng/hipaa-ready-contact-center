// First gate after every ship to the copy: one incoming call, about 70 s.
// Sign in, Answer, sound, Hold, Resume, save a note, Hang up, wrap-up, History.
"use strict";
const { runTest } = require("../scenario.cjs");
const config = require("../config.cjs");
const NOTE = "Gate check note. Fictional data only.";
runTest({
  id: "gate",
  calls: 1,
  maxSeconds: 170,
  async run(ctx) {
    const T = (ctx.details.gateMs = {});
    const maya = await ctx.launchStaff("maya");
    const page = maya.page;
    const bad = [];
    page.on("response", (r) => {
      if (r.status() >= 400 && /\/api\//.test(r.url()) && !/auth\/me/.test(r.url())) bad.push(`${r.status()} ${r.request().method()} ${new URL(r.url()).pathname.replace(/call_[\w-]+/, "ID")}`);
    });
    const mic = await maya.enableMic({ timeoutMs: 20000 });
    ctx.check(mic.ready, "Signed in and microphone ready");
    if (await page.getByRole("button", { name: /^Finish wrap-up$/ }).count()) {
      ctx.note("closed a wrap-up left by an earlier run");
      await maya.finishWrapUp({ outcome: "Resolved", notes: "" });
      await new Promise((r) => setTimeout(r, 3000));
    }
    const btn = (name) => page.getByRole("button", { name }).first();
    const press = async (key, from, to, limit = 8000) => {
      const t0 = Date.now();
      await btn(from).click();
      const ok = await btn(to).waitFor({ state: "visible", timeout: limit }).then(() => true, () => false);
      T[key] = ok ? Date.now() - t0 : null;
      ctx.check(ok, `${key} shows on screen`, `${T[key]} ms`);
    };
    const placed = await ctx.placeInbound({ caller: "caller_a", from: config.CALLER_FROM });
    let call = null;
    const offered = async () => {
      call = ((await ctx.appState(maya)).snapshot?.calls || []).find((c) => c.direction === "inbound" && c.state !== "ended" && c.caller_number === config.CALLER_FROM);
      return call && (call.offered_agent_id === "agt_maya" || call.agent_id === "agt_maya");
    };
    try {
      await ctx.waitFor(offered, { timeoutMs: 20000, label: "call offered" });
    } catch {
      await ctx.sendCallerDtmf(placed.callControlId, "1");
      await ctx.waitFor(offered, { timeoutMs: 30000, label: "call offered after the script pressed 1" });
    }
    await maya.waitForOffer({ timeoutMs: 20000 });
    await new Promise((r) => setTimeout(r, 5000));
    const t0 = Date.now();
    await maya.answer();
    const up = await btn(/^Hold$/).waitFor({ state: "visible", timeout: 12000 }).then(() => true, () => false);
    T.answer = up ? Date.now() - t0 : null;
    ctx.check(up, "Answer shows on screen", `${T.answer} ms`);
    const row = async () => ((await ctx.appState(maya)).snapshot?.calls || []).find((c) => c.id === call.id);
    await ctx.waitFor(async () => (await row())?.state === "bridged", { timeoutMs: 12000, label: "call bridged" });
    const from = Date.now() + 500;
    await new Promise((r) => setTimeout(r, 12500));
    await ctx.verifySound({ staff: maya, ccid: placed.callControlId, staffKey: "maya", callerKey: "caller_a", fromMs: from, toMs: from + 12000, timeoutMs: 30000 });
    await press("hold", /^Hold$/, /^Resume$/);
    await new Promise((r) => setTimeout(r, 3000));
    await press("resume", /^Resume$/, /^Hold$/);
    const box = page.locator('textarea[placeholder="Write what you discussed"]').first();
    const saved = page.waitForResponse((r) => r.request().method() === "POST" && /draft/i.test(r.url() + (r.request().postData() || "")), { timeout: 10000 }).then((r) => r.status(), () => 0);
    await box.fill(NOTE);
    const code = await saved;
    ctx.check(code === 200, "Note is saved", `HTTP ${code}`);
    await maya.hangUp();
    await maya.waitForWrapUp({ timeoutMs: 12000 });
    await maya.finishWrapUp({ outcome: "Resolved", notes: NOTE });
    await ctx.waitFor(async () => {
      const r = await page.evaluate(async (since) => (await fetch("/api/calls/finished?since=" + encodeURIComponent(since))).text(), new Date(Date.now() - 600000).toISOString());
      return r.includes(call.id) && /Resolved/.test(r.slice(r.indexOf(call.id)));
    }, { timeoutMs: 25000, label: "call in History with its outcome" });
    ctx.check(true, "Call is in History");
    ctx.check(bad.length === 0, "No failed request", [...new Set(bad)].join(", "));
    ctx.note("gate ms", T);
  },
});
