const { open, shot, origin, getState } = require("./browser.cjs"),
  assert = require("node:assert/strict");
(async () => {
  const { p, b } = await open({ agent: "agt_luis" }),
    { p: q, b: second } = await open({ agent: "agt_maya" });
  const btn = (name, tab = p) => tab.getByRole("button", { name, exact: true }),
    click = (name) => btn(name).click();
  const done = () =>
    p.waitForFunction(() => !document.querySelector(".progress"));
  try {
    await p.goto(origin);
    await q.goto(origin);
    await click("Start practice call");
    await btn("Answer", q).waitFor();
    await btn("Decline", q).click();
    await p.getByText("The previous offer was reassigned.").waitFor();
    assert.equal(await btn("Answer").count(), 0);
    await p.getByLabel("Agent", { exact: true }).selectOption("agt_luis");
    await btn("Answer").focus();
    await p.keyboard.press("Enter");
    await btn("Mute").waitFor();
    await p.reload();
    // next dev reloads the page once more when its HMR socket connects.
    await p.waitForTimeout(1500);
    await btn("Mute").waitFor();
    assert.equal(
      await p.getByLabel("Agent", { exact: true }).inputValue(),
      "agt_luis",
    );
    if ((await getState(p)).transfersEnabled !== false) {
      await click("Transfer");
      await p.getByRole("radio", { name: /Billing/ }).check();
      await p.route(
        "**/api/calls/*",
        (r) =>
          r.fulfill({
            status: 409,
            contentType: "application/json",
            body: JSON.stringify({ error: "stale", code: "stale" }),
          }),
        { times: 1 },
      );
      await click("Send straight");
      await p
        .getByText("That step already changed. Look at the screen and try again.")
        .waitFor();
      await btn("Send straight").click();
      await p.getByRole("radio", { name: "Transferred", exact: true }).check();
      await click("Finish wrap-up");
    } else {
      assert.equal(await btn("Transfer").count(), 0);
      await click("Hang up");
      await p.getByRole("radio", { name: "Resolved", exact: true }).check();
      await click("Finish wrap-up");
    }
    await btn("Call").waitFor();
    await done();
    await p.getByRole("button", { name: /Jordan Alvarez/ }).click();
    await btn("Call").click();
    await btn("Mute").waitFor();
    await p.getByLabel("Availability").selectOption("Break");
    await p.getByText(/Switching to Break/).waitFor();
    await p.locator('nav a[href="#history"]').click();
    await p
      .locator("header")
      .getByRole("button", { name: "Hold", exact: true })
      .click();
    await btn("Resume").waitFor();
    await click("Hang up");
    await p.locator('nav a[href="#work"]').click();
    await p.getByRole("radio", { name: "Resolved", exact: true }).check();
    await click("Finish wrap-up");
    await btn("Call").waitFor();
    await done();
    assert.equal(await p.getByLabel("Availability").inputValue(), "Break");
    await p.getByLabel("Availability").selectOption("Available");
    console.log(
      "PASS second tab decline and reassignment, keyboard answer, refresh, rejected transfer, line transfer, cross-page hold/end, pending status",
    );
  } finally {
    await b.close();
    await second.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
