const { open, shot, origin, getState } = require("./browser.cjs"),
  assert = require("node:assert/strict");
(async () => {
  const { p, b } = await open();
  let last = "",
    count = {},
    bad = [];
  p.on("request", (r) => {
    if (r.url().includes("test-desk")) bad.push("phone");
    if (r.method() === "POST" && r.url().includes("/api/")) {
      const a = r.postDataJSON()?.action;
      count[a] = (count[a] || 0) + 1;
    }
  });
  p.on("pageerror", (e) => bad.push(e.message));
  p.on("response", (r) => {
    if (r.status() === 409 && r.url().includes("/draft"))
      bad.push(`draft 409 after dispose: ${r.url()}`);
  });
  const btn = (name) => p.getByRole("button", { name, exact: true }),
    click = async (name) => {
      last = name;
      await btn(name).click();
    },
    see = async (name) => btn(name).waitFor(),
    nav = async (name) =>
      p.locator("nav").getByText(name, { exact: true }).click();
  const read = async () => {
    const state = await getState(p);
    const finished = await (
      await p.request.get(origin + "/api/calls/finished")
    ).json();
    const snapshot = state.snapshot;
    const calls = new Map();
    for (const call of snapshot.calls || []) calls.set(call.id, call);
    for (const call of finished.calls || [])
      if (!calls.has(call.id)) calls.set(call.id, call);
    return {
      ...snapshot,
      calls: [...calls.values()].sort((a, b) =>
        String(b.created_at).localeCompare(String(a.created_at)),
      ),
    };
  };
  const ready = async () => {
    await p.waitForFunction(() => !document.querySelector(".progress"));
    await p.waitForTimeout(150);
  };
  const finish = async (preset = "") => {
    await see("Finish wrap-up");
    if (preset) {
      assert.equal(await btn("Finish wrap-up").isDisabled(), false);
      assert.ok(await p.getByRole("radio", { name: preset, exact: true }).isChecked());
    } else {
      assert.ok(await btn("Finish wrap-up").isDisabled());
    }
    await p.getByRole("radio", { name: "Resolved", exact: true }).check();
    await click("Finish wrap-up");
    await p.getByLabel("Phone number or contact").waitFor();
    await ready();
  };
  try {
    await p.goto(origin);
    await see("Start practice call");
    const transfersOn = (await getState(p)).transfersEnabled !== false;
    await click("Start practice call");
    await see("Answer");
    await ready();
    await shot(p, "after/offer");
    await btn("Answer").evaluate((el) => {
      el.click();
      el.click();
    });
    await see("Mute");
    assert.equal(count.answer, 1);
    await p.getByRole("textbox", { name: "Notes" }).fill("Fictional follow-up");
    await nav("Privacy");
    await nav("My work");
    assert.equal(
      await p.getByRole("textbox", { name: "Notes" }).inputValue(),
      "Fictional follow-up",
    );
    await click("Mute");
    await see("Unmute");
    await click("Unmute");
    await click("Hold");
    await see("Resume");
    await shot(p, "after/held");
    await click("Resume");
    await click("Keypad");
    await click("2");
    await ready();
    assert.equal(count.dtmf, 1);
    if (transfersOn) {
      await click("Transfer");
      await p.getByText("Call an outside number", { exact: true }).click();
      await p.getByRole("textbox", { name: "Outside number" }).fill("+14155550142");
      await p.locator("#outside-number-help", { hasText: "Will transfer to +1 (415) 555-0142" }).waitFor();
      await click("Talk first");
      await p.getByText(/^Calling \+1/).waitFor();
      await shot(p, "after/outside-dialing");
      await click("Cancel");
      await see("Mute");
    } else {
      assert.equal(await btn("Transfer").count(), 0);
    }
    await click("Hang up");
    await see("Finish wrap-up");
    await click("Start practice call");
    await ready();
    assert.equal(await btn("Hang up").count(), 0);
    await p.getByRole("radio", { name: "Follow-up needed", exact: true }).check();
    await p.route(
      "**/api/calls/*",
      (r) => r.fulfill({ status: 500, body: "{}" }),
      { times: 1 },
    );
    await click("Finish wrap-up");
    await see("Dismiss");
    assert.equal(
      await p.getByRole("textbox", { name: "Notes" }).inputValue(),
      "Fictional follow-up",
    );
    await click("Dismiss");
    await shot(p, "after/wrap");
    await click("Finish wrap-up");
    await ready();
    assert(
      (await read()).calls.some((c) => c.wrap_notes === "Fictional follow-up"),
    );
    const offered = (await read()).calls.find((c) => c.state === "queued");
    const offeredId = offered?.offered_agent_id;
    if (offeredId)
      await p.getByLabel("Agent", { exact: true }).selectOption(offeredId);
    if (process.env.WORKSPACE_SIGNIN === "1" && offeredId && offeredId !== "agt_maya") {
      const creds = {
        agt_luis: ["luis", "day-agent-pass-2"],
        agt_priya: ["priya", "day-agent-pass-3"],
      }[offeredId];
      if (!creds) throw Error("unknown offered agent " + offeredId);
      const swapped = await p.request.post(origin + "/api/auth/sign-in", {
        data: { username: creds[0], password: creds[1] },
      });
      if (!swapped.ok()) throw Error("sign-in switch failed " + swapped.status());
      await p.reload();
      await ready();
      await p.getByLabel("Agent", { exact: true }).selectOption(offeredId);
    }
    await click("Answer");
    await see("Mute");
    await click("Hang up");
    await finish();
    await p.getByLabel("Phone number or contact").fill("abc");
    assert(await btn("Call").isDisabled());
    await p.getByLabel("Phone number or contact").fill("+14155550181");
    await btn("Call").evaluate((el) => {
      el.click();
      el.click();
    });
    await see("Mute");
    assert.equal(count.outbound, 1);
    if (transfersOn) {
      await click("Transfer");
      await p.getByRole("radio", { name: /Billing/ }).check();
      await click("Send straight");
      await finish("Passed to Billing");
    } else {
      assert.equal(await btn("Transfer").count(), 0);
      await click("Hang up");
      await finish();
    }
    await click("Add");
    await p.getByLabel("Callback number").fill("+14155550182");
    await p.locator("#callback-number-help", { hasText: "Will call back +1 (415) 555-0182" }).waitFor();
    await click("Save callback");
    await click("Call back");
    await see("Mute");
    await click("Hang up");
    await finish();
    assert.deepEqual(bad, []);
    console.log("passed", count);
  } catch (e) {
    console.log("failed after", last, count);
    await p.screenshot({ path: "failure.png" });
    throw e;
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
