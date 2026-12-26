const { open, shot, origin } = require("./browser.cjs"),
  assert = require("node:assert/strict");
(async () => {
  const { p, b } = await open();
  const link = (name) => p.locator("nav").getByText(name, { exact: true });
  const btn = (name) => p.getByRole("button", { name, exact: true });
  const api = "**/api/state";
  let mode = 503,
    commands = 0,
    failSetupSave = false;
  p.on("request", (r) => {
    if (r.method() === "POST" && r.url().includes("/api/")) commands++;
  });
  await p.route(api, (r) => {
    if (!mode) return r.continue();
    if (mode === 401)
      return r.fulfill({
        status: 401,
        contentType: "application/json",
        body: JSON.stringify({ error: "Access ended.", code: "ACCESS_ENDED" }),
      });
    return r.fulfill({ status: mode, body: "{}" });
  });
  await p.route("**/api/telnyx/setup", (r) => {
    if (r.request().method() === "POST") {
      return failSetupSave
        ? r.fulfill({ status: 400, body: "{}" })
        : r.abort();
    }
    return r.fulfill({
      json: {
        phoneNumbers: [
          {
            id: "num_bad",
            phone_number: "+14155550111",
            status: "active",
            connection_id: "conn_not_cc",
            connection_name: "Other connection",
          },
          {
            id: "num_good",
            phone_number: "+14155550112",
            status: "active",
            connection_id: "app_cc",
            connection_name: "Phone system",
          },
        ],
        callControlApplications: [
          {
            id: "app_cc",
            application_name: "Phone system",
            webhook_event_url: "https://example.test/api/telnyx/voice/webhook",
          },
        ],
        phoneSystem: {
          status: "not_working",
          message: "Not working: calls can't come in or go out",
          contact: "Dana",
        },
      },
    });
  });
  try {
    await p.goto(origin);
    await btn("Retry").waitFor();
    mode = 0;
    await btn("Retry").evaluate((el) => el.click());
    await link("Supervisor").focus();
    await p.keyboard.press("Enter");
    await p.getByRole("heading", { name: "Lines", exact: true }).waitFor();
    await p.getByRole("button", { name: /^Available/ }).click();
    await p.getByRole("button", { name: /^Tier 2 Triage/ }).click();
    assert.equal(await p.locator(".staff").count(), 1);
    await link("History").click();
    await p.goBack();
    await p.getByRole("heading", { name: "Lines", exact: true }).waitFor();
    assert.equal(await p.locator(".staff").count(), 1);
    await link("Setup").click();
    await p
      .getByText("Not working: calls can't come in or go out. Tell Dana.")
      .waitFor();
    assert(await p.getByLabel("Ring free staff automatically").count() === 1);
    const number = p.getByLabel("Number customers see");
    const initialNumber = await number.inputValue();
    assert(await btn("Save changes").isDisabled());
    await number.selectOption("+14155550111");
    await p.getByText("This number can't work. It isn't connected to the phone system yet.").waitFor();
    assert(await btn("Save changes").isDisabled());
    await number.selectOption("+14155550112");
    assert.equal(await btn("Save changes").isDisabled(), false);
    p.once("dialog", (e) => e.dismiss());
    await link("History").click();
    await p.waitForTimeout(300);
    assert.equal(new URL(p.url()).hash, "#setup");
    failSetupSave = true;
    await btn("Save changes").click();
    await btn("Dismiss").click();
    assert.equal(await number.inputValue(), "+14155550112");
    await btn("Discard").click();
    assert.equal(await number.inputValue(), initialNumber);
    assert(await btn("Save changes").isDisabled());
    await link("My work").click();
    mode = 503;
    await btn("Reconnect").waitFor();
    assert(await btn("Start practice call").isDisabled());
    await shot(p, "after/stale");
    mode = 0;
    if (await btn("Reconnect").count())
      await btn("Reconnect").evaluate((el) => el.click());
    await btn("Reconnect").waitFor({ state: "hidden" });
    assert.equal(commands, 1);
    mode = 401;
    await p.getByText("Access ended.", { exact: false }).waitFor();
    assert(!(await p.locator("nav").count()));
    console.log(
      "PASS denied, retry, keyboard, metrics, filters, back, dirty guard, invalid config, failed save, stale controls, session expiry",
    );
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
