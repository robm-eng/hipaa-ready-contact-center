// Browser journey for brief roles-4: custom role rights, rename without
// ending sign-in, and who answers which line. Starts the built standalone
// server on a free port in 3170-3179 with a fresh SQLite database and
// made-up people. Run npm run build first, then:
//   .build/quiet.sh node tests/roles-4-browser.cjs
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

function watchPage(page, origin) {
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
  return { pageErrors, consoleErrors, badApi };
}

function quietConsole(entries) {
  return entries.filter(
    (text) =>
      !/favicon/i.test(text) &&
      !/Failed to load resource: the server responded with a status of 409/.test(text) &&
      !/status of 401/.test(text),
  );
}

function splitGateCheck(badApi) {
  return {
    gate: badApi.filter(([status, url]) => status === 401 && url === "/api/auth/me"),
    rest: badApi.filter(([status, url]) => !(status === 401 && url === "/api/auth/me")),
  };
}

async function setTheme(page, theme) {
  await page.evaluate((value) => {
    const select = document.querySelector('select[aria-label="Theme"]');
    if (!select) throw new Error("theme select missing");
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set;
    setter.call(select, value);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  }, theme);
  await page.waitForFunction(
    (value) => document.querySelector(".cc")?.getAttribute("data-theme") === value,
    theme,
  );
}

const shots = [];

async function captureAll(page, selector, state) {
  assert.ok(fs.existsSync(path.join(root, ".build", "shots")), "shots directory exists");
  for (const width of [1440, 375]) {
    const height = width === 375 ? 812 : 900;
    await page.setViewportSize({ width, height });
    for (const theme of ["light", "dark"]) {
      await setTheme(page, theme);
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(100);
      const file = `.build/shots/roles-4-${state}-${width}-${theme}.png`;
      const element = page.locator(selector).first();
      await element.scrollIntoViewIfNeeded();
      await page.evaluate(() => {
        const skip = document.querySelector(".skip");
        if (skip) skip.style.visibility = "hidden";
      });
      await page.screenshot({ path: file });
      await page.evaluate(() => {
        const skip = document.querySelector(".skip");
        if (skip) skip.style.visibility = "";
      });
      const overflow = await page.evaluate((sel) => {
        const section = document.querySelector(sel);
        return {
          doc: document.documentElement.scrollWidth - innerWidth,
          section: section ? section.scrollWidth - section.clientWidth : 0,
        };
      }, selector);
      assert.ok(overflow.doc <= 1, `${state} ${width}: page overflows by ${overflow.doc}`);
      assert.ok(overflow.section <= 1, `${state} ${width}: section overflows by ${overflow.section}`);
      if (width === 375) {
        const cramped = await page.evaluate(() => {
          const out = [];
          for (const table of document.querySelectorAll(".access-people-table")) {
            for (const td of table.querySelectorAll(
              'tr[data-on] > td[data-label]:not([data-label="Actions"]):not([data-label="Edit"])',
            )) {
              const style = getComputedStyle(td);
              if (style.position === "relative" && parseFloat(style.paddingLeft) < 84) {
                out.push([td.dataset.label, style.paddingLeft]);
              }
            }
          }
          return out;
        });
        assert.deepEqual(cramped, [], `${state} 375: expanded row labels overlap values`);
      }
      shots.push(file);
    }
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await setTheme(page, "light");
}

function personRow(page, username) {
  return page
    .locator(".access-people-table tbody > tr")
    .filter({ has: page.locator('td[data-label="Username"]', { hasText: new RegExp(`^${username}$`) }) })
    .first();
}

function setupNav(page) {
  return page.locator('nav[aria-label="Setup sections"]');
}

async function openSetupSection(page, label, waitSelector) {
  await setupNav(page).getByRole("link", { name: label, exact: true }).click();
  if (waitSelector) await page.locator(waitSelector).first().waitFor();
}

async function signInWithTemp(browser, origin, username, tempPassword, newPassword, route) {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    reducedMotion: "reduce",
  });
  if (route) await context.route("**/api/state*", route);
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  const diag = watchPage(page, origin);
  await page.goto(origin);
  await page.getByRole("heading", { name: "Sign in", exact: true }).waitFor();
  await page.locator('input[name="username"]').fill(username);
  await page.locator('input[name="password"]').fill(tempPassword);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByRole("heading", { name: "Choose your password", exact: true }).waitFor();
  await page.locator('input[name="new_password"]').fill(newPassword);
  await page.locator('input[name="confirm_password"]').fill(newPassword);
  await page.getByRole("button", { name: "Save password", exact: true }).click();
  await page.locator('nav[aria-label="Pages"]').waitFor();
  return { context, page, diag };
}

async function main() {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "roles-4-"));
  const dbPath = path.join(tempDir, "roles4.sqlite");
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
    CC_SUPERVISION: "1",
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
    fs.rmSync(path.join(root, ".build", "shots"), { recursive: true, force: true });
    fs.mkdirSync(path.join(root, ".build", "shots"), { recursive: true });

    async function api(pathname, { method = "GET", cookie, body, headers: extraHeaders } = {}) {
      const headers = { ...(extraHeaders ?? {}) };
      if (cookie) headers.cookie = cookie;
      if (body !== undefined) headers["content-type"] = "application/json";
      const response = await fetch(origin + pathname, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const data = await response.json().catch(() => null);
      return { status: response.status, data };
    }

    browser = await chromium.launch({ executablePath: chromiumPath, headless: true });

    // Admin window: first admin creates a role and a person through the UI.
    const adminContext = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      reducedMotion: "reduce",
    });
    const adminPage = await adminContext.newPage();
    adminPage.setDefaultTimeout(20000);
    const adminDiag = watchPage(adminPage, origin);
    await adminPage.goto(origin);
    await adminPage.getByRole("heading", { name: "Sign in", exact: true }).waitFor();
    await adminPage.getByRole("button", { name: "Set up the first admin", exact: true }).click();
    await adminPage.getByRole("heading", { name: "First admin", exact: true }).waitFor();
    await adminPage.locator('input[name="setup_password"]').fill("browser-setup-pass");
    await adminPage.locator('input[name="username"]').fill("avery.admin");
    await adminPage.locator('input[name="display_name"]').fill("Avery Admin");
    await adminPage.locator('input[name="password"]').fill("admin-pass-1234");
    await adminPage.getByRole("button", { name: "Create first admin", exact: true }).click();
    await adminPage.locator('nav[aria-label="Pages"]').waitFor();
    await adminPage.getByRole("heading", { name: "Setup", exact: true }).waitFor();
    await setupNav(adminPage).waitFor();
    await openSetupSection(adminPage, "Roles", ".access-roles-table tbody > tr");

    const adminCookie = (await adminContext.cookies(origin))
      .map((cookie) => `${cookie.name}=${cookie.value}`)
      .join("; ");

    // 1. Create the Front desk lead role from Agent plus two choices.
    const rolesRoot = adminPage.locator(".access-roles");
    await rolesRoot.getByRole("button", { name: "Add role", exact: true }).click();
    const addRoleForm = adminPage.locator("#access-role-add");
    await addRoleForm.waitFor();
    await addRoleForm.locator('select[name="start_from"]').selectOption("agent");
    await addRoleForm.locator('input[name="role_name"]').fill("Front desk lead");
    const roleCheck = (name) => addRoleForm.getByRole("checkbox", { name, exact: true });
    await roleCheck("See everyone's calls, notes and history").check();
    await roleCheck("Listen to live calls").check();
    assert.equal(await roleCheck("Coach staff during a call").isChecked(), false);
    await captureAll(adminPage, ".access-roles", "add-role");
    await addRoleForm.getByRole("button", { name: "Save role", exact: true }).click();
    await rolesRoot
      .locator(".access-status")
      .filter({ hasText: "Added role Front desk lead." })
      .waitFor();

    // 2. Add Dana with that role, taking calls on two lines.
    await openSetupSection(adminPage, "People", ".access-people-table tbody > tr");
    const peopleRoot = adminPage.locator(".access-people");
    await peopleRoot.getByRole("button", { name: "Add person", exact: true }).click();
    const addPersonForm = adminPage.locator("#access-add-form");
    await addPersonForm.waitFor();
    await addPersonForm.locator('input[name="display_name"]').fill("Dana Reeds");
    await addPersonForm.locator('input[name="username"]').fill("dana.reeds");
    await addPersonForm
      .locator('select[name="role"]')
      .selectOption({ label: "Front desk lead" });
    assert.equal(
      (await addPersonForm.locator('select[name="role"] option').allTextContents()).includes(
        "Front desk lead",
      ),
      true,
      "Add person role list comes from server roles",
    );
    assert.equal(await addPersonForm.getByRole("checkbox", { name: "Also takes calls", exact: true }).count(), 1);
    await addPersonForm.getByRole("checkbox", { name: "Also takes calls", exact: true }).check();
    await addPersonForm.getByRole("checkbox", { name: "General Support", exact: true }).check();
    await addPersonForm.getByRole("checkbox", { name: "Billing", exact: true }).check();
    await addPersonForm.getByRole("button", { name: "Save person", exact: true }).click();
    const tempBlock = adminPage.locator(".access-temp-password");
    await tempBlock.waitFor();
    const danaTemp = (await tempBlock.textContent()).trim();
    assert.ok(danaTemp.length >= 8, "temp password shown");
    await peopleRoot
      .locator(".access-status")
      .filter({ hasText: "Added Dana Reeds." })
      .waitFor();
    assert.equal(
      (await personRow(adminPage, "dana.reeds").locator('td[data-label="Role"]').textContent()).includes(
        "Front desk lead",
      ),
      true,
    );

    // 3. Rosa is a made-up supervisor: lines:manage without users:manage.
    const rosa = await api("/api/people", {
      method: "POST",
      cookie: adminCookie,
      body: {
        kind: "create",
        username: "rosa.diaz",
        display_name: "Rosa Diaz",
        role: "supervisor",
        takes_calls: true,
        profile: "new",
        line_ids: ["q_intake"],
      },
    });
    assert.equal(rosa.status, 200, JSON.stringify(rosa.data));
    const rosaTemp = rosa.data.temp_password;
    assert.ok(rosaTemp, "Rosa temp password");

    // 4. Dana signs in with her temporary password in a second window.
    const fakeCall = {
      id: "call_browser_demo",
      direction: "inbound",
      state: "bridged",
      queue_id: "q_intake",
      line_id: "q_intake",
      skill: "intake",
      priority: 5,
      agent_id: "agt_maya",
      offered_agent_id: null,
      connected_at: new Date().toISOString(),
      waiting_since: new Date().toISOString(),
      queue_entered_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      callback_id: null,
      staff_audio: "browser",
      relay_version: 1,
      parts: [],
      transfer: null,
      joining: null,
      disposition: null,
      listen: [],
      coach: [],
      caller_label: "Test caller",
      caller_number: "+14155550199",
      muted: false,
      held: false,
    };
    let injectFakeCall = true;
    async function withBrowserCall(route) {
      if (!injectFakeCall) return route.continue();
      const response = await route.fetch();
      const text = await response.text();
      let data = null;
      try {
        data = JSON.parse(text);
      } catch {}
      if (data && data.snapshot && Array.isArray(data.snapshot.calls)) {
        if (!data.snapshot.calls.some((call) => call.id === fakeCall.id)) {
          data.snapshot.calls = [...data.snapshot.calls, fakeCall];
        }
        return route.fulfill({ response, json: data });
      }
      return route.fulfill({ response, body: text });
    }
    const dana = await signInWithTemp(
      browser,
      origin,
      "dana.reeds",
      danaTemp,
      "dana-pass-1234",
      withBrowserCall,
    );
    await dana.page.locator(".me-name").waitFor();
    assert.equal((await dana.page.locator(".me-name").textContent()).trim(), "Dana Reeds");
    assert.equal((await dana.page.locator(".me-role").textContent()).trim(), "Front desk lead");
    const danaNav = (await dana.page.locator('nav[aria-label="Pages"] a').allTextContents()).map(
      (text) => text.trim(),
    );
    assert.deepEqual(danaNav, ["My work", "Supervisor", "History", "Privacy"]);
    for (const forbidden of ["Setup", "Reports", "People", "Roles"]) {
      assert.equal(danaNav.includes(forbidden), false, `Dana nav has no ${forbidden}`);
    }
    await dana.page.getByRole("link", { name: "Supervisor", exact: true }).click();
    await dana.page.getByRole("heading", { name: "Supervisor", exact: true }).waitFor();
    const supervision = dana.page.locator("section.supervision-live");
    await supervision.getByRole("heading", { name: "Live calls", exact: true }).waitFor();
    await supervision.getByRole("button", { name: "Listen", exact: true }).waitFor();
    assert.equal(
      await dana.page.getByRole("button", { name: "Coach", exact: true }).count(),
      0,
      "Dana has Listen without Coach",
    );
    assert.equal(
      await dana.page.getByRole("heading", { name: "Reports", exact: true }).count(),
      0,
    );
    assert.equal(
      await dana.page.getByRole("heading", { name: "People", exact: true }).count(),
      0,
    );
    await dana.page.evaluate(() => {
      window.__roles4Marker = "kept";
    });
    const danaCookie = (await dana.context.cookies(origin))
      .map((cookie) => `${cookie.name}=${cookie.value}`)
      .join("; ");

    // 5. Admin reloads for current versions, then corrects Dana's name and
    // username; her sign-in stays open.
    await adminPage.reload();
    await adminPage.locator('nav[aria-label="Pages"]').waitFor();
    await adminPage.getByRole("heading", { name: "Setup", exact: true }).waitFor();
    await adminPage.getByRole("heading", { name: "People", exact: true }).waitFor();
    await adminPage.locator(".access-people-table tbody > tr").first().waitFor();
    await adminPage.getByRole("button", { name: "Change name for Dana Reeds", exact: true }).click();
    const renameForm = adminPage.getByRole("form", { name: "Change name for Dana Reeds" });
    await renameForm.waitFor();
    await renameForm.locator('input[name="rename_display_name"]').fill("Dana Reed");
    await renameForm.locator('input[name="rename_username"]').fill("dana.reed");
    await renameForm.getByRole("button", { name: "Save name", exact: true }).click();
    await adminPage.waitForFunction(() => {
      const root = document.querySelector(".access-people");
      if (!root) return false;
      return (
        root.textContent.includes("Saved name for Dana Reed.") ||
        Boolean(root.querySelector(".access-error"))
      );
    });
    const renameError = await adminPage
      .locator(".access-people .access-error")
      .allTextContents();
    assert.deepEqual(renameError, [], "rename saved without error");
    await peopleRoot
      .locator(".access-status")
      .filter({ hasText: "Saved name for Dana Reed. Their sign-in stays open." })
      .waitFor();
    assert.equal(await personRow(adminPage, "dana.reed").count(), 1);
    await dana.page.waitForFunction(
      () => document.querySelector(".me-name")?.textContent.trim() === "Dana Reed",
    );
    assert.equal(
      await dana.page.evaluate(() => window.__roles4Marker),
      "kept",
      "Dana window did not reload after rename",
    );
    const danaMe = await api("/api/auth/me", { cookie: danaCookie });
    assert.equal(danaMe.status, 200, "Dana sign-in stays alive after rename");
    assert.equal(danaMe.data.person?.display_name, "Dana Reed");
    assert.equal(danaMe.data.role_name, "Front desk lead");

    // 6. Supervisor opens Setup: only who answers which line, no people or roles.
    const rosaWindow = await signInWithTemp(
      browser,
      origin,
      "rosa.diaz",
      rosaTemp,
      "rosa-pass-1234",
    );
    await rosaWindow.page.getByRole("link", { name: "Setup", exact: true }).click();
    await rosaWindow.page.getByRole("heading", { name: "Setup", exact: true }).waitFor();
    const lineStaff = rosaWindow.page.locator(".line-staff");
    await lineStaff.locator(".line-staff-table tbody tr").first().waitFor();
    assert.equal(await rosaWindow.page.locator(".access-people").count(), 0);
    assert.equal(await rosaWindow.page.locator(".access-roles").count(), 0);
    assert.equal(await rosaWindow.page.locator(".access-activity").count(), 0);
    const lineStaffText = await lineStaff.textContent();
    assert.match(lineStaffText, /Who answers which line/);
    assert.match(lineStaffText, /Dana Reed/);
    assert.equal(lineStaffText.includes("dana.reed"), false);
    assert.equal(lineStaffText.includes("rosa.diaz"), false);
    assert.equal(lineStaffText.includes("avery.admin"), false);
    assert.equal(lineStaffText.includes("Username"), false);
    assert.equal(lineStaffText.includes("Access"), false);
    assert.equal(lineStaffText.includes("Add person"), false);
    assert.equal(lineStaffText.includes("Add role"), false);
    assert.equal(lineStaffText.includes("Remove"), false);
    assert.equal(await lineStaff.getByRole("button", { name: "Add person", exact: true }).count(), 0);
    assert.equal(await lineStaff.getByRole("button", { name: "Remove", exact: true }).count(), 0);
    const rosaCookie = (await rosaWindow.context.cookies(origin))
      .map((cookie) => `${cookie.name}=${cookie.value}`)
      .join("; ");
    const rosaPeople = await api("/api/people", { cookie: rosaCookie });
    assert.equal(rosaPeople.status, 403);
    const rosaLines = await api("/api/lines/staff", { cookie: rosaCookie });
    assert.equal(rosaLines.status, 200);

    // Point 2: with personal login on, turn the seeded triage agent away so
    // the made-up caller waits. Then make Dana Available on her own desk
    // without the injected demo call before the supervisor gives her the line.
    injectFakeCall = false;
    await dana.page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await dana.page.waitForFunction(() => {
      const select = document.querySelector('select[aria-label="Agent"]');
      return Boolean(select && !select.disabled);
    });
    const danaMeNow = await api("/api/auth/me", { cookie: danaCookie });
    assert.equal(danaMeNow.status, 200, JSON.stringify(danaMeNow.data));
    const danaStaffId = danaMeNow.data.person?.staff_id;
    assert.ok(danaStaffId, "Dana has a staff profile");
    await dana.page.locator('select[aria-label="Agent"]').selectOption(danaStaffId);
    await dana.page.waitForFunction(
      (id) => document.querySelector('select[aria-label="Agent"]')?.value === id,
      danaStaffId,
    );
    const danaEndpoint = await api("/api/agent", {
      method: "POST",
      cookie: danaCookie,
      body: {
        agentId: danaStaffId,
        endpointType: "pstn",
        endpointValue: "+14155550144",
      },
    });
    assert.equal(danaEndpoint.status, 200, JSON.stringify(danaEndpoint.data));
    await dana.page.waitForFunction(() => {
      const select = document.querySelector('select[aria-label="Availability"]');
      return Boolean(select && !select.disabled);
    });
    await dana.page.locator('select[aria-label="Availability"]').selectOption("Available");
    await dana.page.waitForFunction(
      () => document.querySelector('select[aria-label="Availability"]')?.value === "Available",
    );
    const priyaAway = await api("/api/routing", {
      method: "POST",
      cookie: adminCookie,
      body: { agent: { id: "agt_priya", status: "Away" } },
    });
    assert.equal(priyaAway.status, 200, JSON.stringify(priyaAway.data));
    const waitingCall = await api("/api/calls", {
      method: "POST",
      cookie: danaCookie,
      body: {
        action: "simulate_inbound",
        queueId: "q_triage",
        callerLabel: "Made-up caller",
        callerNumber: "+14155550188",
        reason: "Made-up reason",
      },
    });
    assert.equal(waitingCall.status, 200, JSON.stringify(waitingCall.data));
    const waitingState = await api("/api/state", {
      cookie: adminCookie,
      headers: { "x-cc-page-version": "dev" },
    });
    assert.equal(waitingState.status, 200, JSON.stringify(waitingState.data));
    const waiting = waitingState.data.snapshot.calls.find(
      (call) => call.caller_label === "Made-up caller",
    );
    assert.ok(waiting, "made-up caller is waiting");
    assert.equal(waiting.queue_id, "q_triage");
    assert.equal(waiting.state, "queued");
    assert.equal(waiting.offered_agent_id, null);
    await dana.page.getByText("Made-up caller", { exact: true }).first().waitFor();

    await rosaWindow.page
      .getByRole("checkbox", { name: "Dana Reed answers Tier 2 Triage", exact: true })
      .check();
    await lineStaff.getByRole("button", { name: "Save who answers", exact: true }).click();
    await lineStaff
      .locator(".lines-saved")
      .filter({ hasText: "Saved. Used on the next call. A call in progress is not changed." })
      .waitFor();

    // The waiting caller rings at Dana in that same turn.
    await dana.page.waitForFunction(() => {
      const bar = document.querySelector("section.callbar");
      const status = bar?.querySelector(".bar-state [role='status']");
      return Boolean(bar && status?.textContent.includes("Incoming call"));
    });
    const offeredBar = dana.page.locator("section.callbar");
    assert.match(await offeredBar.textContent(), /Made-up caller/);
    assert.equal(
      await offeredBar.getByRole("button", { name: "Answer", exact: true }).isEnabled(),
      true,
    );
    assert.equal(
      await offeredBar.getByRole("button", { name: "Decline", exact: true }).count(),
      1,
      "the offered caller can be declined by Dana",
    );
    const offeredState = await api("/api/state", {
      cookie: adminCookie,
      headers: { "x-cc-page-version": "dev" },
    });
    assert.equal(offeredState.status, 200, JSON.stringify(offeredState.data));
    const offeredCall = offeredState.data.snapshot.calls.find(
      (call) => call.caller_label === "Made-up caller",
    );
    assert.ok(offeredCall, "made-up caller still present");
    assert.equal(offeredCall.offered_agent_id, danaStaffId);
    assert.equal(offeredCall.connected_at, null);
    assert.ok(["queued", "agent_ringing"].includes(offeredCall.state));
    await rosaWindow.page.getByText("Made-up caller", { exact: true }).first().waitFor();
    assert.match(await rosaWindow.page.locator(".worklist").textContent(), /Offered to Dana Reed/);
    await captureAll(rosaWindow.page, ".line-staff", "line-staff");

    // 7. Admin removes Listen from Front desk lead; Dana's window updates without reload.
    await openSetupSection(adminPage, "Roles", ".access-roles-table tbody > tr");
    await adminPage
      .locator(".access-roles-table tbody > tr")
      .filter({ has: adminPage.locator('td[data-label="Role"]', { hasText: /^Front desk lead$/ }) })
      .first()
      .getByRole("button", { name: "Change role Front desk lead", exact: true })
      .click();
    const editRoleForm = adminPage.locator(".access-roles form.access-role-form");
    await editRoleForm.waitFor();
    await editRoleForm.getByRole("checkbox", { name: "Listen to live calls", exact: true }).uncheck();
    assert.equal(
      (await editRoleForm.locator(".access-role-change-line").textContent()).trim(),
      "This changes what 1 person can do, starting with their next action.",
    );
    await captureAll(adminPage, ".access-roles", "change-notice");
    await editRoleForm.getByRole("button", { name: "Save changes", exact: true }).click();
    await rolesRoot
      .locator(".access-status")
      .filter({ hasText: "Saved role Front desk lead." })
      .waitFor();
    await dana.page.waitForFunction(() => {
      const buttons = [...document.querySelectorAll("button")];
      return !buttons.some((button) => button.textContent.trim() === "Listen");
    });
    assert.equal(
      await dana.page.getByRole("button", { name: "Coach", exact: true }).count(),
      0,
    );
    assert.equal(
      await dana.page.evaluate(() => window.__roles4Marker),
      "kept",
      "Dana window did not reload after role change",
    );

    // 8. Delete refused with Dana's name.
    const frontDeskRow = adminPage
      .locator(".access-roles-table tbody > tr")
      .filter({ has: adminPage.locator('td[data-label="Role"]', { hasText: /^Front desk lead$/ }) })
      .first();
    await frontDeskRow.getByRole("button", { name: "Delete role Front desk lead", exact: true }).click();
    const refused = adminPage.getByRole("group", { name: "Confirm delete Front desk lead" });
    await refused.waitFor();
    assert.match(await refused.textContent(), /Dana Reed/);
    assert.equal(await refused.getByRole("button", { name: "Delete role", exact: true }).count(), 0);
    await captureAll(adminPage, ".access-roles", "delete-refused");
    await refused.getByRole("button", { name: "Close", exact: true }).click();
    await refused.waitFor({ state: "detached" });

    // 9. The last admin cannot move or remove themselves.
    await openSetupSection(adminPage, "People", ".access-people-table tbody > tr");
    await adminPage.getByRole("button", { name: "Change role for Avery Admin", exact: true }).click();
    const selfRoleForm = adminPage.getByRole("form", { name: "Change role for Avery Admin" });
    await selfRoleForm.waitFor();
    const selfRoleOptions = (
      await selfRoleForm.locator("select option").allTextContents()
    ).map((text) => text.trim());
    assert.ok(selfRoleOptions.includes("Front desk lead"), "Change role uses server role names");
    await selfRoleForm.locator("select").selectOption({ label: "Front desk lead" });
    await selfRoleForm.getByRole("button", { name: "Save role", exact: true }).click();
    await selfRoleForm
      .locator(".access-error")
      .filter({ hasText: "Ask another admin to change your own access." })
      .waitFor();
    await selfRoleForm.getByRole("button", { name: "Cancel", exact: true }).click();
    await selfRoleForm.waitFor({ state: "detached" });
    await adminPage.getByRole("button", { name: "Remove Avery Admin", exact: true }).click();
    const selfRemove = adminPage.getByRole("group", { name: "Confirm remove Avery Admin" });
    await selfRemove.waitFor();
    await selfRemove.getByRole("button", { name: "Remove", exact: true }).click();
    await selfRemove
      .locator(".access-error")
      .filter({ hasText: "Ask another admin to change your own access." })
      .waitFor();
    await selfRemove.getByRole("button", { name: "Cancel", exact: true }).click();
    await selfRemove.waitFor({ state: "detached" });

    // 10. Direct server calls with Dana's session: 403 where not allowed.
    const deniedCalls = [
      ["GET", "/api/people"],
      ["POST", "/api/people"],
      ["GET", "/api/roles"],
      ["POST", "/api/roles"],
      ["GET", "/api/audit"],
      ["GET", "/api/lines/staff"],
      ["POST", "/api/lines/staff"],
    ];
    for (const [method, pathname] of deniedCalls) {
      const body =
        method === "POST"
          ? { kind: "create", name: "Nope", permissions: ["call:own"] }
          : undefined;
      const attempt = await api(pathname, { method, cookie: danaCookie, body });
      assert.equal(attempt.status, 403, `${method} ${pathname} with Dana's session`);
    }
    const danaState = await api("/api/state", { cookie: danaCookie });
    assert.equal(danaState.status, 200);

    // 11. Reload admin and capture people, roles list, activity log, change password.
    await adminPage.reload();
    await adminPage.locator('nav[aria-label="Pages"]').waitFor();
    await adminPage.getByRole("heading", { name: "Setup", exact: true }).waitFor();
    await adminPage.locator(".access-people-table tbody > tr").first().waitFor();
    const danaAfter = personRow(adminPage, "dana.reed");
    const danaRowText = await danaAfter.textContent();
    assert.match(danaRowText, /Dana Reed/);
    assert.match(danaRowText, /Front desk lead/);
    assert.match(danaRowText, /General Support/);
    assert.match(danaRowText, /Billing/);
    await captureAll(adminPage, ".access-people", "people");
    await openSetupSection(adminPage, "Roles", ".access-roles-table tbody > tr");
    await captureAll(adminPage, ".access-roles", "roles-list");

    await openSetupSection(adminPage, "Activity log", ".access-activity-table tbody tr");
    const activity = adminPage.locator(".access-activity");
    await activity.locator(".access-activity-table tbody tr").first().waitFor();
    const activityText = await activity.locator(".access-activity-table").textContent();
    for (const expected of [
      /Created role Front desk lead with \d+ permissions/,
      /Added Dana Reed as a Front desk lead/,
      /Changed Dana Reeds's name to Dana Reed and username from dana.reeds to dana.reed/,
      /Changed role Front desk lead: removed Listen to live calls/,
      /Changed Dana Reed's lines: added Tier 2 Triage/,
    ]) {
      assert.match(activityText, expected);
    }
    await captureAll(adminPage, ".access-activity", "activity");

    await adminPage.getByRole("button", { name: "Change password", exact: true }).click();
    const dialog = adminPage.getByRole("dialog");
    await dialog.waitFor();
    await captureAll(adminPage, ".access-dialog", "change-password");
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await dialog.waitFor({ state: "detached" });

    assert.deepEqual(adminDiag.pageErrors, [], "no admin page errors");
    const adminConsole = quietConsole(adminDiag.consoleErrors);
    assert.deepEqual(adminConsole, [], "no admin console errors");
    assert.equal(
      adminDiag.consoleErrors.filter((text) => /status of 401/.test(text)).length,
      1,
      "only the pre-sign-in check is a 401",
    );
    const adminSplit = splitGateCheck(adminDiag.badApi);
    assert.equal(adminSplit.gate.length, 1, "admin page checks sign-in once");
    const adminBad = adminSplit.rest.filter(
      ([status, url]) => !(status === 409 && url === "/api/people"),
    );
    assert.deepEqual(adminBad, [], "no unexpected admin API failures");
    assert.equal(
      adminSplit.rest.filter(([status, url]) => status === 409 && url === "/api/people").length,
      2,
      "two expected self-change refusals",
    );
    const danaSplit = splitGateCheck(dana.diag.badApi);
    assert.equal(danaSplit.gate.length, 1, "Dana page checks sign-in once");
    assert.deepEqual(danaSplit.rest, [], "no failed API calls in Dana's window");
    assert.deepEqual(dana.diag.pageErrors, [], "no Dana page errors");
    assert.deepEqual(quietConsole(dana.diag.consoleErrors), [], "no Dana console errors");
    const rosaSplit = splitGateCheck(rosaWindow.diag.badApi);
    assert.equal(rosaSplit.gate.length, 1, "Rosa page checks sign-in once");
    assert.deepEqual(rosaSplit.rest, [], "no failed API calls in Rosa's window");
    assert.deepEqual(rosaWindow.diag.pageErrors, [], "no Rosa page errors");
    assert.deepEqual(quietConsole(rosaWindow.diag.consoleErrors), [], "no Rosa console errors");
    assert.equal(shots.length, 32);
    console.log(JSON.stringify({ ok: true, port, shots }, null, 2));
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
