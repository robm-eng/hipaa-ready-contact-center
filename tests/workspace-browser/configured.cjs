const { open, shot, origin, getState } = require("./browser.cjs"),
  assert = require("node:assert/strict");
(async () => {
  const { p, b } = await open();
  try {
    const data = await getState(p);
    Object.assign(data, {
      mode: "live",
      liveReady: true,
      signatureEnforced: false,
      apiKeyConfigured: true,
    });
    const s = data.snapshot;
    s.calls = [];
    s.callbacks = [];
    const req = [];
    await p.route("**/api/**", (r) => {
      const path = new URL(r.request().url()).pathname;
      if (r.request().method() !== "GET") {
        req.push(path);
        return r.abort();
      }
      if (path === "/api/auth/me" || path === "/api/people") return r.continue();
      if (path === "/api/recordings/settings" || path === "/api/recordings")
        return r.continue();
      if (path === "/api/state") return r.fulfill({ json: data });
      if (path === "/api/calls/finished")
        return r.fulfill({ json: { calls: [], legs: [], callbacks: [] } });
      if (path === "/api/events") return r.continue();
      if (path === "/api/telnyx/setup")
        return r.fulfill({
          json: {
            phoneNumbers: [],
            callControlApplications: [],
            keyTest: { ok: false },
            phoneSystem: {
              status: "not_working",
              message: "Not working: calls can't come in or go out",
              contact: "the person who installed this system",
            },
          },
        });
      req.push(path);
      return r.abort();
    });
    await p.goto(origin);
    await p.getByText("Phone needed", { exact: true }).waitFor();
    await p.getByLabel("Phone number or contact").fill("+14155550181");
    assert(
      await p.getByRole("button", { name: "Call", exact: true }).isDisabled(),
    );
    await p.setViewportSize({ width: 320, height: 740 });
    await shot(p, "after/mock-320");
    await p.locator('nav a[href="#setup"]').click();
    await p
      .getByText(
        "Not working: calls can't come in or go out. Tell the person who installed this system.",
        { exact: true },
      )
      .waitFor();
    assert(await p.getByRole("button", { name: "Save changes" }).isDisabled());
    await shot(p, "after/mock-setup");
    await p.setViewportSize({ width: 1280, height: 800 });
    await p.locator('nav a[href="#work"]').click();
    await p.addStyleTag({ content: "html{zoom:2}" });
    await shot(p, "after/zoom");
    assert.deepEqual(req, []);
    console.log(
      "Checked mock only, no writes, no media, live sample block, setup error, CSS zoom",
    );
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
