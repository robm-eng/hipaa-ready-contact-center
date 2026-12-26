// Browser check for the Setup Roles section (brief roles-3 points 1-5).
// Starts the built standalone server on a free port in 3170-3179 with a
// temporary SQLite database and made-up people. Run npm run build first, then
// run through .build/quiet.sh:
//   .build/quiet.sh node tests/roles-screen-browser.cjs
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

let chromium;
try {
  ({ chromium } = require("playwright-core"));
} catch {
  ({ chromium } = require("/path/to/home/.hermes/hermes-agent/node_modules/playwright-core"));
}
const chromiumPath =
  process.env.CHROMIUM_PATH ||
  "/path/to/home/Library/Caches/ms-playwright/chromium-1217/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";
const root = path.resolve(__dirname, "..");

function freePort() {
  return new Promise((resolve, reject) => {
    const tryPort = (port) => {
      if (port > 3179) return reject(new Error("No free port in 3170-3179"));
      const probe = net.createServer();
      probe.once("error", () => tryPort(port + 1));
      probe.once("listening", () => probe.close(() => resolve(port)));
      probe.listen(port, "127.0.0.1");
    };
    tryPort(3170);
  });
}

function cookiePair(response) {
  const raw = response.headers.get("set-cookie") || "";
  return raw.split(";")[0];
}

async function waitForServer(origin, child, timeoutMs = 120000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (child.exitCode !== null) throw new Error(`standalone server exited early with ${child.exitCode}`);
    try {
      const response = await fetch(origin + "/api/health");
      if (response.status === 200) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("standalone server did not start in time");
}

async function main() {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "roles-screen-"));
  const dbPath = path.join(tempDir, "roles.sqlite");
  const env = { ...process.env };
  for (const key of [
    "TELNYX_API_KEY",
    "TELNYX_PUBLIC_KEY",
    "TELNYX_LITELLM_API_KEY",
    "TELNYX_FAX_APPLICATION_ID",
    "TELNYX_MESSAGING_PROFILE_ID",
  ]) {
    delete env[key];
  }
  Object.assign(env, {
    CC_OPERATOR_PASSWORD: "browser-setup-pass",
    CC_PERSON_LOGIN: "1",
    CC_SESSION_SECRET: "test-signin-secret",
    CC_TRANSFERS: "1",
    CC_BUSY_LINES: "1",
    CC_LOCAL_DB_PATH: dbPath,
    HOSTNAME: "127.0.0.1",
    PORT: String(port),
  });
  const serverFile = path.join(root, "build", "standalone", "server.js");
  if (!fs.existsSync(serverFile)) {
    throw new Error("build/standalone/server.js is missing; run npm run build first");
  }
  const server = spawn(process.execPath, [serverFile], {
    cwd: root,
    env,
    stdio: "ignore",
    detached: true,
  });
  let browser;
  try {
    await waitForServer(origin, server);
    const post = async (pathname, body, cookie) => {
      const headers = { "content-type": "application/json" };
      if (cookie) headers.cookie = cookie;
      const response = await fetch(origin + pathname, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
      const data = await response.json().catch(() => ({}));
      assert.equal(
        response.status,
        200,
        `${pathname}: ${response.status} ${JSON.stringify(data)}`,
      );
      return { response, data };
    };
    const getJson = async (pathname, cookie) => {
      const response = await fetch(origin + pathname, {
        headers: cookie ? { cookie } : undefined,
      });
      const data = await response.json().catch(() => ({}));
      assert.equal(response.status, 200, `${pathname}: ${response.status} ${JSON.stringify(data)}`);
      return data;
    };

    const adminSetup = await post("/api/auth/first-admin", {
      setup_password: "browser-setup-pass",
      username: "browser.admin",
      display_name: "Browser Admin",
      password: "admin-pass-1234",
    });
    const adminCookie = cookiePair(adminSetup.response);
    assert.ok(adminCookie.startsWith("cc_access_session="), "admin cookie set");

    const choicesData = await getJson("/api/roles", adminCookie);
    const choiceByKey = new Map(choicesData.permission_choices.map((choice) => [choice.key, choice]));
    const grantsOf = (...keys) => [
      ...new Set(keys.flatMap((key) => choiceByKey.get(key).grants)),
    ];

    // Made-up role with four active people so the change notice and delete
    // refusal have names and counts to show.
    const billing = await post(
      "/api/roles",
      { kind: "create", name: "Billing", permissions: grantsOf("calls.take", "calls.see_all") },
      adminCookie,
    );
    const billingId = billing.data.role.id;
    for (const [username, displayName] of [
      ["maya.chen", "Maya Chen"],
      ["luis.reyes", "Luis Reyes"],
      ["priya.shah", "Priya Shah"],
      ["owen.brooks", "Owen Brooks"],
    ]) {
      const created = await post(
        "/api/people",
        {
          kind: "create",
          username,
          display_name: displayName,
          role: billingId,
          takes_calls: false,
          profile: "none",
        },
        adminCookie,
      );
      assert.ok(created.data.temp_password, `temp password for ${displayName}`);
    }

    // Second admin signs in separately for the two-admins-at-once check.
    const secondCreated = await post(
      "/api/people",
      {
        kind: "create",
        username: "second.admin",
        display_name: "Second Admin",
        role: "admin",
        takes_calls: false,
        profile: "none",
      },
      adminCookie,
    );
    let secondCookie = cookiePair(
      (
        await post("/api/auth/sign-in", {
          username: "second.admin",
          password: secondCreated.data.temp_password,
        })
      ).response,
    );
    const secondChanged = await post(
      "/api/auth/change-password",
      { new_password: "second-admin-pass-2" },
      secondCookie,
    );
    secondCookie = cookiePair(secondChanged.response) || secondCookie;
    assert.ok(secondCookie.startsWith("cc_access_session="), "second admin cookie set");

    browser = await chromium.launch({ executablePath: chromiumPath, headless: true });
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      reducedMotion: "reduce",
    });
    const [cookieName, ...cookieParts] = adminCookie.split("=");
    await context.addCookies([
      { name: cookieName, value: cookieParts.join("="), url: origin },
    ]);
    const page = await context.newPage();
    page.setDefaultTimeout(20000);
    const pageErrors = [];
    const consoleErrors = [];
    const badApi = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") consoleErrors.push(message.text());
    });
    page.on("response", (response) => {
      if (response.url().startsWith(origin + "/api/") && response.status() >= 400) {
        badApi.push([response.status(), response.url().replace(origin, "")]);
      }
    });

    const button = (name) => page.getByRole("button", { name, exact: true });
    const checkbox = (name) => page.getByRole("checkbox", { name, exact: true });
    const rowFor = (name) =>
      page
        .locator(".access-roles-table tbody > tr")
        .filter({ has: page.locator('td[data-label="Role"]', { hasText: new RegExp(`^${name}$`) }) })
        .first();

    async function setTheme(theme) {
      await page.evaluate((value) => {
        const select = document.querySelector('select[aria-label="Theme"]');
        if (!select) throw new Error("theme select missing");
        const setter = Object.getOwnPropertyDescriptor(
          HTMLSelectElement.prototype,
          "value",
        ).set;
        setter.call(select, value);
        select.dispatchEvent(new Event("change", { bubbles: true }));
      }, theme);
      await page.waitForFunction(
        (value) => document.querySelector(".cc")?.getAttribute("data-theme") === value,
        theme,
      );
    }

    const shots = [];
    async function capture(state, width, theme) {
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(120);
      const file = `.build/shots/roles-3-${state}-${width}-${theme}.png`;
      // Element captures extend beyond the viewport; the fixed, off-screen
      // Skip to content link would otherwise paint inside the stitched clip.
      await page.evaluate(() => {
        const skip = document.querySelector(".skip");
        if (skip) skip.style.visibility = "hidden";
      });
      await page.locator(".access-roles").screenshot({ path: file });
      await page.evaluate(() => {
        const skip = document.querySelector(".skip");
        if (skip) skip.style.visibility = "";
      });
      const overflow = await page.evaluate(() => {
        const section = document.querySelector(".access-roles");
        return {
          doc: document.documentElement.scrollWidth - innerWidth,
          section: section ? section.scrollWidth - section.clientWidth : 0,
        };
      });
      assert.ok(overflow.doc <= 1, `${state} ${width}: page overflows by ${overflow.doc}`);
      assert.ok(overflow.section <= 1, `${state} ${width}: roles section overflows by ${overflow.section}`);
      shots.push(file);
    }
    async function captureAll(state) {
      for (const width of [1440, 375]) {
        await page.setViewportSize({ width, height: width === 1440 ? 900 : 900 });
        for (const theme of ["light", "dark"]) {
          await setTheme(theme);
          await capture(state, width, theme);
        }
      }
      await page.setViewportSize({ width: 1440, height: 900 });
      await setTheme("light");
    }

    await page.goto(origin);
    await page.waitForFunction(() => !document.querySelector(".progress"));
    await page.getByRole("link", { name: "Setup", exact: true }).click();
    await page.getByRole("heading", { name: "Setup", exact: true }).waitFor();
    await page
      .locator('nav[aria-label="Setup sections"]')
      .getByRole("link", { name: "Roles", exact: true })
      .click();
    await page.getByRole("heading", { name: "Roles", exact: true }).waitFor();
    await page.locator(".access-roles-table tbody > tr").first().waitFor();
    fs.mkdirSync(path.join(root, ".build", "shots"), { recursive: true });

    // 1. List: names, active counts, one-line summaries, Admin locked.
    assert.equal(await rowFor("Admin").locator("td.access-actions button").count(), 0);
    assert.match(
      await rowFor("Admin").locator('td[data-label="What it may do"]').textContent(),
      /^Can do everything\. This role can't be changed\.$/,
    );
    assert.equal(
      (await rowFor("Admin").locator('td[data-label="Active people"]').textContent()).trim(),
      "2",
    );
    assert.equal(
      (await rowFor("Billing").locator('td[data-label="Active people"]').textContent()).trim(),
      "4",
    );
    assert.equal(
      (await rowFor("Billing").locator('td[data-label="What it may do"]').textContent()).trim(),
      "Takes calls, sees everyone's calls.",
    );
    assert.equal(
      (await rowFor("Agent").locator('td[data-label="What it may do"]').textContent()).trim(),
      "Takes calls, transfers calls.",
    );
    assert.equal(await rowFor("Agent").getByRole("button", { name: "Put back Agent" }).count(), 0);
    assert.equal(await rowFor("Agent").getByRole("button", { name: "Delete role Agent" }).count(), 0);
    assert.equal(await rowFor("Billing").getByRole("button", { name: "Put back Billing" }).count(), 0);
    await captureAll("list");

    // 2. Add role: groups, Start from, check-box rules, note, admin line.
    await button("Add role").click();
    const addForm = page.locator("#access-role-add");
    await addForm.waitFor();
    assert.equal(
      await addForm.locator("select[name=start_from] option").allTextContents().then((items) => items.map((x) => x.trim())).then((items) => items.join("|")),
      "Blank|Agent|Supervisor|Billing",
    );
    assert.deepEqual(
      await addForm.locator("fieldset legend").allTextContents().then((items) => items.map((x) => x.trim())),
      ["Calls", "Everyone's calls", "Setup"],
    );
    assert.equal(
      (await addForm.locator(".access-role-admin-note").textContent()).trim(),
      "Only Admins can manage people and roles and read the activity log.",
    );
    assert.equal(await checkbox("Take and make calls").isChecked(), false);

    await checkbox("Coach staff during a call").check();
    assert.equal(await checkbox("See everyone's calls, notes and history").isChecked(), true);
    assert.equal(await checkbox("Listen to live calls").isChecked(), true);
    assert.equal(await checkbox("Coach staff during a call").isChecked(), true);
    assert.equal(
      (await addForm.locator(".access-role-note").textContent()).trim(),
      "Also ticks See everyone's calls, notes and history and Listen to live calls.",
    );

    await checkbox("Listen to live calls").uncheck();
    assert.equal(await checkbox("Coach staff during a call").isChecked(), false);
    assert.equal(await checkbox("See everyone's calls, notes and history").isChecked(), true);
    assert.equal(
      (await addForm.locator(".access-role-note").textContent()).trim(),
      "Also unticks Coach staff during a call.",
    );

    await addForm.locator("select[name=start_from]").selectOption("");
    assert.equal(await checkbox("See everyone's calls, notes and history").isChecked(), false);
    await addForm.locator("input[name=role_name]").fill("Night Desk");
    await checkbox("Take and make calls").check();
    await checkbox("See reports").check();
    assert.equal(await checkbox("See everyone's calls, notes and history").isChecked(), true);
    assert.equal(
      (await addForm.locator(".access-role-note").textContent()).trim(),
      "Also ticks See everyone's calls, notes and history.",
    );
    await captureAll("add");
    await button("Save role").click();
    await page
      .locator(".access-roles .access-status")
      .filter({ hasText: "Added role Night Desk." })
      .waitFor();
    assert.equal(
      (await rowFor("Night Desk").locator('td[data-label="What it may do"]').textContent()).trim(),
      "Takes calls, sees everyone's calls, reports.",
    );
    assert.equal(
      (await rowFor("Night Desk").locator('td[data-label="Active people"]').textContent()).trim(),
      "0",
    );

    // 3. Change: same form with the active-people notice before saving.
    await rowFor("Billing").getByRole("button", { name: "Change role Billing" }).click();
    const editForm = page.locator(".access-roles form.access-role-form");
    await editForm.waitFor();
    assert.equal(await editForm.locator("input[name=edit_role_name]").inputValue(), "Billing");
    assert.equal(await editForm.locator("select[name=edit_start_from]").count(), 0);
    assert.equal(await editForm.locator(".access-role-change-line").count(), 0);
    assert.equal(
      (await editForm.locator(".access-role-admin-note").textContent()).trim(),
      "Only Admins can manage people and roles and read the activity log.",
    );
    assert.equal(await checkbox("Take and make calls").isChecked(), true);
    assert.equal(await checkbox("See everyone's calls, notes and history").isChecked(), true);
    await checkbox("See reports").check();
    assert.equal(
      (await editForm.locator(".access-role-change-line").textContent()).trim(),
      "This changes what 4 people can do, starting with their next action.",
    );
    await captureAll("change");
    await checkbox("See reports").uncheck();
    await editForm.getByRole("button", { name: "Cancel", exact: true }).click();
    await editForm.waitFor({ state: "detached" });

    // 4. Delete refused for Billing (four active people named, way to People).
    await rowFor("Billing").getByRole("button", { name: "Delete role Billing" }).click();
    const refused = page.getByRole("group", { name: "Confirm delete Billing" });
    await refused.waitFor();
    for (const name of ["Maya Chen", "Luis Reyes", "Priya Shah", "Owen Brooks"]) {
      assert.ok((await refused.textContent()).includes(name), `refused names ${name}`);
    }
    assert.equal(await refused.getByRole("button", { name: "Delete role", exact: true }).count(), 0);
    await captureAll("delete-refused");
    await refused.getByRole("button", { name: "Go to People", exact: true }).click();
    await page.waitForFunction(
      () =>
        document.activeElement?.tagName === "H2" &&
        document.activeElement.textContent.trim() === "People",
    );
    await page
      .locator('nav[aria-label="Setup sections"]')
      .getByRole("link", { name: "Roles", exact: true })
      .click();
    await page.locator(".access-roles-table tbody > tr").first().waitFor();

    // 5. Two admins at once: the second save is stale, keeps ticks until
    // Load it again, then shows the latest role.
    await rowFor("Billing").getByRole("button", { name: "Change role Billing" }).click();
    const staleForm = page.locator(".access-roles form.access-role-form");
    await staleForm.waitFor();
    await staleForm.locator("input[name=edit_role_name]").fill("Billing Team");
    await checkbox("See reports").check();
    const currentForSecond = await getJson("/api/roles", secondCookie);
    const billingNow = currentForSecond.roles.find((role) => role.id === billingId);
    assert.equal(billingNow.version, 1);
    const otherAdminChange = await post(
      "/api/roles",
      {
        kind: "change",
        role_id: billingId,
        name: "Billing Desk",
        permissions: grantsOf("calls.take", "calls.see_all", "setup.settings"),
        target_version: billingNow.version,
      },
      secondCookie,
    );
    assert.equal(otherAdminChange.data.role.version, 2);
    await staleForm.getByRole("button", { name: "Save changes", exact: true }).click();
    await staleForm
      .getByRole("alert")
      .filter({ hasText: "Someone else changed this role. Load it again." })
      .waitFor();
    assert.equal(await staleForm.locator("input[name=edit_role_name]").inputValue(), "Billing Team");
    assert.equal(await checkbox("See reports").isChecked(), true);
    assert.equal(
      await staleForm.getByRole("button", { name: "Save changes", exact: true }).isDisabled(),
      true,
    );
    await staleForm.getByRole("button", { name: "Load it again", exact: true }).click();
    await page.waitForFunction(
      () =>
        document.querySelector(".access-roles form.access-role-form input[name=edit_role_name]")
          ?.value === "Billing Desk",
    );
    assert.equal(await checkbox("See reports").isChecked(), false);
    assert.equal(await checkbox("General settings").isChecked(), true);
    assert.equal(
      await staleForm
        .getByRole("alert")
        .filter({ hasText: "Someone else changed this role. Load it again." })
        .count(),
      0,
    );
    await staleForm.getByRole("button", { name: "Cancel", exact: true }).click();
    await staleForm.waitFor({ state: "detached" });

    // Put back only when Agent/Supervisor differ from the start.
    const currentAgent = (await getJson("/api/roles", secondCookie)).roles.find(
      (role) => role.id === "agent",
    );
    const agentWithoutOutside = currentAgent.permissions.filter(
      (name) => name !== "call:transfer_outside",
    );
    await post(
      "/api/roles",
      {
        kind: "change",
        role_id: "agent",
        permissions: agentWithoutOutside,
        target_version: currentAgent.version,
      },
      secondCookie,
    );
    await page.reload();
    await page.waitForFunction(() => !document.querySelector(".progress"));
    await page.getByRole("link", { name: "Setup", exact: true }).click();
    await page.getByRole("heading", { name: "Setup", exact: true }).waitFor();
    await page
      .locator('nav[aria-label="Setup sections"]')
      .getByRole("link", { name: "Roles", exact: true })
      .click();
    await page.getByRole("heading", { name: "Roles", exact: true }).waitFor();
    await rowFor("Agent").getByRole("button", { name: "Put back Agent" }).waitFor();
    assert.equal(await rowFor("Supervisor").getByRole("button", { name: "Put back Supervisor" }).count(), 0);
    await rowFor("Agent").getByRole("button", { name: "Put back Agent" }).click();
    await page
      .locator(".access-roles .access-status")
      .filter({ hasText: /Put Agent back/ })
      .waitFor();
    assert.equal(await rowFor("Agent").getByRole("button", { name: "Put back Agent" }).count(), 0);
    const restored = (await getJson("/api/roles", secondCookie)).roles.find(
      (role) => role.id === "agent",
    );
    assert.equal(restored.permissions.includes("call:transfer_outside"), true);

    // Delete a role with no active people: confirmation then removal.
    await rowFor("Night Desk").getByRole("button", { name: "Delete role Night Desk" }).click();
    const deleteForm = page.getByRole("group", { name: "Confirm delete Night Desk" });
    await deleteForm.waitFor();
    assert.match(await deleteForm.textContent(), /Delete Night Desk\?/);
    await deleteForm.getByRole("button", { name: "Cancel", exact: true }).click();
    await deleteForm.waitFor({ state: "detached" });
    await rowFor("Night Desk").getByRole("button", { name: "Delete role Night Desk" }).click();
    await deleteForm.waitFor();
    await deleteForm.getByRole("button", { name: "Delete role", exact: true }).click();
    await page
      .locator(".access-roles .access-status")
      .filter({ hasText: "Deleted role Night Desk." })
      .waitFor();
    assert.equal(await rowFor("Night Desk").count(), 0);

    assert.deepEqual(pageErrors, [], "no page errors");
    const expectedConflict = badApi.filter(([status, url]) => status === 409 && url === "/api/roles");
    assert.equal(expectedConflict.length, 1, "one expected stale-save conflict");
    const visibleConsole = consoleErrors.filter(
      (text) =>
        !/favicon/i.test(text) &&
        !/Failed to load resource: the server responded with a status of 409/.test(text),
    );
    assert.deepEqual(visibleConsole, [], "no console errors");
    const unexpectedApi = badApi.filter(([status, url]) => !(status === 409 && url === "/api/roles"));
    assert.deepEqual(unexpectedApi, [], "no unexpected failed API calls");
    assert.equal(shots.length, 16);
    console.log(JSON.stringify({ ok: true, port, shots, badApi }, null, 2));
  } finally {
    if (browser) await browser.close().catch(() => {});
    try {
      process.kill(-server.pid, "SIGTERM");
    } catch {
      try {
        server.kill("SIGTERM");
      } catch {}
    }
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  }
}

main().catch((error) => {
  console.error("FAILED", error);
  process.exit(1);
});
