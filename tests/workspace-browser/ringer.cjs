// Browser regression for the incoming-call ringer: prompt, test ring, settings,
// looping on offer, banner on every page, multiple tabs, stop conditions, and
// blocked-sound handling. Requires a fresh demo server (see README.md).
const { chromium, request: playwrightRequest } = require("playwright-core");
const assert = require("node:assert/strict");
const { getState, readState, prepare, viewport, wantSignIn, ACCOUNTS } = require("./browser.cjs");

const origin = process.env.WORKSPACE_ORIGIN || "http://127.0.0.1:3105";
const executablePath = process.env.CHROMIUM_PATH;

async function newPage(browser, { blockPlay = false } = {}) {
  const context = await browser.newContext({
    viewport,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  page.on("pageerror", (error) => {
    process.exitCode = 1;
    console.error("Page error:", error.message);
  });
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) {
      process.exitCode = 1;
      console.error("Unexpected network destination", url.origin);
      return route.abort();
    }
    return route.continue();
  });
  await page.addInitScript((block) => {
    window.__audioEvents = [];
    const originalPlay = HTMLMediaElement.prototype.play;
    const originalPause = HTMLMediaElement.prototype.pause;
    HTMLMediaElement.prototype.play = function play() {
      window.__audioEvents.push({
        type: "play",
        src: this.getAttribute("src"),
        loop: this.loop,
        volume: this.volume,
      });
      if (block) {
        return Promise.reject(
          Object.assign(new Error("blocked by test"), {
            name: "NotAllowedError",
          }),
        );
      }
      return originalPlay.apply(this, arguments);
    };
    HTMLMediaElement.prototype.pause = function pause() {
      window.__audioEvents.push({ type: "pause" });
      return originalPause.apply(this, arguments);
    };
  }, blockPlay);
  await prepare(page);
  await page.goto(origin);
  await page.getByRole("button", { name: "Start practice call" }).waitFor();
  return { context, page };
}

const button = (page, name) =>
  page.getByRole("button", { name, exact: true });
const ready = async (page, name) => {
  await button(page, name).waitFor();
  await button(page, name).click({ trial: true });
};
const audioState = (page) =>
  page.evaluate(() => {
    const el = document.querySelector("audio");
    return el
      ? { src: el.getAttribute("src"), paused: el.paused, volume: el.volume, loop: el.loop }
      : null;
  });
const finishWrap = async (page) => {
  await button(page, "Finish wrap-up").waitFor();
  await page.getByRole("radio", { name: "Resolved", exact: true }).check();
  await button(page, "Finish wrap-up").click();
  await page.getByLabel("Phone number or contact").waitFor();
};
async function queuedCalls(page) {
  const state = await getState(page);
  return (state.snapshot?.calls ?? []).filter(
    (call) => call.state === "queued",
  );
}
async function offeredAgentId(page) {
  const queued = (await queuedCalls(page))
    .filter((call) => call.offered_agent_id)
    .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
  return queued[0]?.offered_agent_id ?? null;
}
async function waitForNewOffer(page, beforeIds) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const queued = await queuedCalls(page);
    const fresh = queued.find((call) => !beforeIds.includes(call.id));
    if (fresh) return fresh;
    await page.waitForTimeout(100);
  }
  throw new Error("timed out waiting for a new queued call");
}
async function simulateInbound(page, tabs = [page]) {
  const status = await page.evaluate(async () => {
    const response = await fetch("/api/calls", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "simulate_inbound",
        queueId: "q_intake",
        callerLabel: "Jordan Alvarez",
        callerNumber: "+14155550181",
        reason: "Fictional referral follow-up",
      }),
    });
    return response.status;
  });
  assert.equal(status, 200, "simulate_inbound succeeded");
  const offeredId = await offeredAgentId(page);
  if (!offeredId) return;
  for (const tab of tabs) {
    const picker = tab.getByLabel("Agent", { exact: true });
    if (await picker.count()) await picker.selectOption(offeredId);
  }
}

(async () => {
  const browser = await chromium.launch({
    executablePath,
    args: ["--autoplay-policy=no-user-gesture-required"],
  });
  try {
    const { context, page } = await newPage(browser);
    try {
      const state = await readState((url, options) => page.request.get(url, options));
      assert.equal(state.mode, "demo", "requires an isolated demo server");
      assert.equal(state.apiKeyConfigured, false);
      // Enable-ringer prompt appears at sign-in and the audio element carries
      // only the local alert asset.
      await page
        .getByText("Turn on the ringer to hear incoming calls.")
        .waitFor();
      const initial = await audioState(page);
      assert.equal(initial.src, "/sounds/ring-classic.wav");
      assert.equal(initial.paused, true);

      // Open the ringer panel: volume, ringtone, mute, and Turn on.
      await button(page, "Ringer").click();
      await page.getByLabel("Ringer volume").waitFor();
      assert.equal(await page.getByLabel("Ringtone").inputValue(), "classic");
      await page.locator(".ringer-panel").getByRole("button", { name: "Turn on", exact: true }).click();
      await page.getByRole("button", { name: "Test ring" }).waitFor();
      await page.waitForFunction(() => {
        const el = document.querySelector("audio");
        return el && !el.paused;
      });

      // Remembered settings: volume, ringtone, and enabled survive a reload.
      await page.getByLabel("Ringer volume").evaluate((el) => {
        const setter = Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          "value",
        ).set;
        setter.call(el, "40");
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await page.getByLabel("Ringtone").selectOption("chime");
      await page.waitForFunction(() => {
        const el = document.querySelector("audio");
        return (
          el?.getAttribute("src") === "/sounds/ring-chime.wav" &&
          Math.abs(el.volume - 0.4) < 0.01
        );
      });
      await button(page, "Ringer").click();
      await page.reload();
      await page.getByRole("button", { name: "Start practice call" }).waitFor();
      assert.equal(
        await page.getByRole("button", { name: "Turn on" }).count(),
        0,
        "enabled ringer prompt is gone after reload",
      );
      const reloaded = await audioState(page);
      assert.equal(reloaded.src, "/sounds/ring-chime.wav");
      assert.equal(reloaded.paused, true);
      const remembered = await page.evaluate(() => {
        const settings = Object.keys(localStorage)
          .filter((key) => key.startsWith("aie.ringer.settings."))
          .map((key) => JSON.parse(localStorage.getItem(key)));
        const enabled = Object.keys(localStorage)
          .filter((key) => key.startsWith("aie.ringer.enabled."))
          .map((key) => localStorage.getItem(key));
        return { settings, enabled };
      });
      assert.equal(remembered.settings.length, 1);
      assert.ok(Math.abs(remembered.settings[0].volume - 0.4) < 0.01);
      assert.equal(remembered.settings[0].ringtone, "chime");
      assert.deepEqual(remembered.enabled, ["1"]);

      // A second tab in the same browser shares the enabled flag and the ring
      // lease, so only one tab plays the outgoing alert tone.
      const second = await context.newPage();
      second.setDefaultTimeout(15000);
      second.on("pageerror", (error) => {
        process.exitCode = 1;
        console.error("Second page error:", error.message);
      });
      await second.addInitScript(() => {
        window.__audioEvents = [];
        const originalPlay = HTMLMediaElement.prototype.play;
        HTMLMediaElement.prototype.play = function play() {
          window.__audioEvents.push({
            type: "play",
            src: this.getAttribute("src"),
            loop: this.loop,
          });
          return originalPlay.apply(this, arguments);
        };
      });
      await second.goto(origin);
      await second.getByRole("button", { name: "Start practice call" }).waitFor();
      assert.equal(
        await second.getByRole("button", { name: "Turn on" }).count(),
        0,
        "second tab is already enabled",
      );

      // Simulate an incoming call in the first tab. Both tabs see the banner
      // for the offered agent, but exactly one plays the ring sound.
      const beforeIds = (await queuedCalls(page)).map((call) => call.id);
      await button(page, "Start practice call").click();
      const freshOffer = await waitForNewOffer(page, beforeIds);
      if (freshOffer.offered_agent_id) {
        const picker = page.getByLabel("Agent", { exact: true });
        if (await picker.count())
          await picker.selectOption(freshOffer.offered_agent_id);
        const secondPicker = second.getByLabel("Agent", { exact: true });
        if (await secondPicker.count())
          await secondPicker.selectOption(freshOffer.offered_agent_id);
      }
      await button(page, "Answer").waitFor();
      await button(second, "Answer").waitFor();
      await page.waitForFunction(
        () => document.title.includes("Incoming call"),
        null,
        { timeout: 5000 },
      );
      await page.waitForFunction(
        () => {
          const el = document.querySelector("audio");
          return el && !el.paused && el.loop;
        },
        null,
        { timeout: 5000 },
      );
      await page.waitForTimeout(1100);
      const playing = [];
      for (const tab of [page, second]) {
        const s = await audioState(tab);
        if (s && !s.paused) playing.push(tab);
      }
      assert.equal(playing.length, 1, "exactly one tab rings for one offer");
      const ringingState = await audioState(playing[0]);
      assert.ok(Math.abs(ringingState.volume - 0.4) < 0.01, "remembered volume applies to the ring");
      assert.equal(ringingState.src, "/sounds/ring-chime.wav");
      const banners = await page.locator(".callbar.ringing").count();
      assert.equal(banners, 1);

      // Answer stops the ring in every tab and clears the banner.
      await button(page, "Answer").click();
      await button(page, "Mute").waitFor();
      await page.waitForFunction(() => {
        const el = document.querySelector("audio");
        return el && el.paused;
      });
      await second.waitForFunction(() => {
        const el = document.querySelector("audio");
        return el && el.paused;
      });
      assert.equal(
        await page.evaluate(() => document.title.includes("Incoming call")),
        false,
      );
      await second.close();

      // Call controls and keyboard shortcuts work; the banner shows on every
      // page and stops on decline.
      // Shortcuts are ignored while a command is in flight, exactly like the
      // buttons, so wait for the control to be enabled and not just visible.
      await ready(page, "Mute");
      await page.keyboard.press("m");
      await ready(page, "Unmute");
      await page.keyboard.press("m");
      await ready(page, "Mute");
      await page.keyboard.press("h");
      await ready(page, "Resume");
      await page.keyboard.press("h");
      await ready(page, "Hold");
      await button(page, "Hang up").click();
      await finishWrap(page);

      await page.locator("nav").getByText("Supervisor", { exact: true }).click();
      await page.getByRole("heading", { name: "Supervisor" }).waitFor();
      await simulateInbound(page, [page]);
      await button(page, "Answer").waitFor();
      await button(page, "Decline").waitFor();
      await page.waitForFunction(() => {
        const el = document.querySelector("audio");
        return el && !el.paused && el.loop;
      });
      await page.waitForFunction(() => document.title.includes("Incoming call"));
      await button(page, "Decline").click();
      await page.waitForFunction(
        () => !document.querySelector(".callbar.ringing"),
      );
      await page.waitForFunction(() => {
        const el = document.querySelector("audio");
        return el && el.paused;
      });
      assert.equal(
        await page.evaluate(
          () => document.title.includes("Incoming call") === false,
        ),
        true,
      );
      // Clean up the requeued call left by the decline so the next steps start
      // with an empty queue.
      const cleanupState = await getState(page);
      const cleanupHelpers = new Map();
      for (const call of (cleanupState.snapshot?.calls ?? []).filter(
        (item) => item.state === "queued",
      )) {
        let sender = page.request;
        let owner = null;
        if (wantSignIn) {
          owner = call.offered_agent_id || call.agent_id || "agt_maya";
          if (!cleanupHelpers.has(owner)) {
            const [username, password] = ACCOUNTS[owner] || ACCOUNTS.agt_maya;
            const helper = await playwrightRequest.newContext();
            const signIn = await helper.post(origin + "/api/auth/sign-in", {
              data: { username, password },
            });
            assert.equal(signIn.status(), 200, "cleanup sign-in as " + owner);
            cleanupHelpers.set(owner, helper);
          }
          sender = cleanupHelpers.get(owner);
        }
        await sender.post(origin + "/api/calls/" + encodeURIComponent(call.id), {
          data: { action: "hangup", ...(owner ? { agentId: owner } : {}) },
        });
      }
      for (const helper of cleanupHelpers.values()) await helper.dispose();
      await page.waitForTimeout(300);

      // Muting keeps the visual banner but stops the sound.
      await page.locator("nav").getByText("My work", { exact: true }).click();
      await button(page, "Ringer").click();
      await page
        .getByLabel("Silent: show calls without sound")
        .check();
      await button(page, "Ringer").click();
      await simulateInbound(page, [page]);
      await button(page, "Answer").waitFor();
      await page.waitForTimeout(400);
      const mutedAudio = await audioState(page);
      assert.equal(mutedAudio.paused, true, "muted ringer stays silent");
      assert.equal(await page.locator(".callbar.ringing").count(), 1);
      await button(page, "Answer").click();
      await button(page, "Mute").waitFor();
      await button(page, "Hang up").click();
      await finishWrap(page);
      console.log("passed ringer browser flow");
    } finally {
      await context.close();
    }

    // Blocked autoplay: the user sees a clear warning and a retry control.
    const blocked = await newPage(browser, { blockPlay: true });
    try {
      await button(blocked.page, "Turn on").click();
      const alert = blocked.page.locator(".ringer-notice.alert");
      await alert.waitFor();
      assert.match(
        await alert.innerText(),
        /blocking the ring sound/i,
      );
      const attempts = await blocked.page.evaluate(
        () => window.__audioEvents.filter((e) => e.type === "play").length,
      );
      await button(blocked.page, "Turn on").click();
      await blocked.page.waitForFunction(
        (count) =>
          window.__audioEvents.filter((e) => e.type === "play").length > count,
        attempts,
      );
      await alert.waitFor();
      console.log("passed blocked-sound flow");
    } finally {
      await blocked.context.close();
    }
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
