// Phone menu builder browser run. Uses the production build made by
// `npm run build`, starts an isolated demo server on 127.0.0.1:3178 (no .env,
// no Telnyx keys), signs in made-up people, drives the real Setup > Phone
// menu screen and saves pictures in .build/shots.
//
// Run: npm run build && node tests/workspace-browser/menus.cjs
// Optional: APP_PORT=3170-3179 CC_BUSY_LINES=1|0 SHOTS_DIR=.build/shots
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const assert = require("node:assert/strict");

const ROOT = path.resolve(__dirname, "../..");
const PORT = Number(process.env.APP_PORT || 3178);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.SHOTS_DIR
  ? path.resolve(process.env.SHOTS_DIR)
  : path.join(ROOT, ".build/shots");
const BUSY = process.env.CC_BUSY_LINES ?? "1";
const playwrightPath =
  process.env.PLAYWRIGHT_CORE ||
  "/private/var/folders/j9/xfb8qs090v9fpry7hygf3ccr0000gn/T/opencode/ui-refinement/node_modules/playwright-core";
const chromiumPath =
  process.env.CHROMIUM_PATH ||
  path.join(
    os.homedir(),
    "Library/Caches/ms-playwright/chromium-1217/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
  );
const { chromium } = require(playwrightPath);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cc-menu-browser-"));
const dbPath = path.join(tmp, "menu.sqlite");
const logPath = path.join(tmp, "next.log");
const setupPassword = "local-setup-password-1";
const admin = {
  username: "dana",
  displayName: "Dana Reyes",
  password: "menu-admin-pass-1",
};
const supervisor = {
  username: "priya",
  displayName: "Priya Shah",
  password: "menu-supervisor-pass-1",
};
const NUMBER = "+14155550190";
const CALLER = "+14155550199";
let child = null;
let browser = null;
const checks = [];
function check(name, ok, detail = "") {
  if (!ok) throw new Error(`CHECK FAILED: ${name}${detail ? ` — ${detail}` : ""}`);
  checks.push(name);
  console.log(`ok ${name}`);
}

function startServer() {
  if (!fs.existsSync(path.join(ROOT, "build/standalone/server.js"))) {
    throw new Error("Run npm run build first (build/standalone/server.js is missing).");
  }
  const fd = fs.openSync(logPath, "w");
  child = spawn(process.execPath, [path.join(ROOT, "server.mjs")], {
    cwd: ROOT,
    detached: true,
    stdio: ["ignore", fd, fd],
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
      NODE_ENV: "production",
      PORT: String(PORT),
      HOST: "127.0.0.1",
      CC_LOCAL_DB_PATH: dbPath,
      CC_PERSON_LOGIN: "1",
      CC_SESSION_SECRET: "menu-browser-session-secret",
      CC_OPERATOR_PASSWORD: setupPassword,
      CC_TRANSFERS: "1",
      CC_BUSY_LINES: BUSY,
    },
  });
}
async function stopServer() {
  if (!child) return;
  const current = child;
  child = null;
  try {
    process.kill(-current.pid, "SIGTERM");
  } catch {
    try {
      current.kill("SIGTERM");
    } catch {}
  }
  await Promise.race([
    new Promise((resolve) => current.once("exit", resolve)),
    sleep(2500),
  ]);
  try {
    process.kill(-current.pid, "SIGKILL");
  } catch {}
}
async function waitHealth() {
  for (let i = 0; i < 240; i += 1) {
    try {
      const res = await fetch(`${ORIGIN}/health`, { signal: AbortSignal.timeout(2000) });
      if (res.ok) return;
    } catch {}
    await sleep(500);
  }
  throw new Error(`server did not start; see ${logPath}`);
}
async function shot(page, name, { viewport = false } = {}) {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(120);
  fs.mkdirSync(SHOTS, { recursive: true });
  const file = path.join(SHOTS, `${name}.png`);
  if (viewport) {
    await page.screenshot({ path: file, fullPage: false });
  } else {
    const size = page.viewportSize();
    const resetScroll = () =>
      page.evaluate(() => {
        window.scrollTo(0, 0);
        document.querySelectorAll("main").forEach((node) => {
          node.scrollTop = 0;
        });
      });
    await resetScroll();
    const section = page.locator(".menu-section");
    const measure = () =>
      section.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return {
          left: r.left + window.scrollX,
          top: r.top + window.scrollY,
          bottom: r.bottom + window.scrollY,
          width: r.width,
          height: r.height,
        };
      });
    const box = await measure();
    const fitHeight = Math.min(9000, Math.max(size.height, Math.ceil(box.bottom + 24)));
    try {
      if (fitHeight > size.height) {
        await page.setViewportSize({ width: size.width, height: fitHeight });
        await page.waitForTimeout(180);
      }
      await resetScroll();
      await page.waitForTimeout(120);
      const rect = await measure();
      const pad = 16;
      const left = Math.max(0, Math.floor(rect.left - pad));
      const right = Math.min(size.width, Math.ceil(rect.left + rect.width + pad));
      await page.screenshot({
        path: file,
        clip: {
          x: left,
          y: Math.max(0, Math.floor(rect.top)),
          width: right - left,
          height: Math.ceil(rect.height),
        },
      });
    } finally {
      if (fitHeight > size.height) await page.setViewportSize(size);
    }
  }
  const width = await page.evaluate(() => ({
    doc: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    main: Math.max(0, ...[...document.querySelectorAll("main")].map((m) => m.scrollWidth - m.clientWidth)),
  }));
  check(`${name} has no sideways overflow`, width.doc <= 1 && width.main <= 1, JSON.stringify(width));
  console.log(`shot ${name}.png`);
}
async function api(context, method, pathname, data) {
  const res = await context.request.fetch(ORIGIN + pathname, {
    method,
    ...(data !== undefined ? { data } : {}),
    headers: { "content-type": "application/json", "x-cc-page-version": "dev" },
  });
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status(), ok: res.ok(), body };
}
async function navTo(page, label) {
  await page.locator("nav").getByText(label, { exact: true }).click();
}
async function openMenu(page) {
  await page.waitForSelector(".menu-key-head, .menu-readonly-line", { timeout: 60000 });
  await page.waitForFunction(() => !document.querySelector(".progress"));
}

async function run() {
  startServer();
  await waitHealth();
  browser = await chromium.launch({ executablePath: chromiumPath });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    reducedMotion: "reduce",
  });
  const pageErrors = [];
  context.on("page", (page) => {
    page.on("pageerror", (error) => pageErrors.push(String(error.message || error)));
    page.setDefaultTimeout(20000);
  });

  const first = await api(context, "POST", "/api/auth/first-admin", {
    setup_password: setupPassword,
    username: admin.username,
    display_name: admin.displayName,
    password: admin.password,
  });
  check("first admin created", first.ok, `${first.status} ${JSON.stringify(first.body).slice(0, 200)}`);
  const added = await api(context, "POST", "/api/people", {
    kind: "create",
    username: supervisor.username,
    display_name: supervisor.displayName,
    role: "supervisor",
    staff_id: "agt_priya",
  });
  check(
    "supervisor person created",
    added.ok && Boolean(added.body?.temp_password),
    `${added.status} ${JSON.stringify(added.body).slice(0, 200)}`,
  );

  // Replace the demo route with a made-up 555-01xx number.
  const addRoute = await api(context, "POST", "/api/routing", {
    route: {
      phone_number: NUMBER,
      label: "Main line",
      queue_map: { "1": "q_intake", "2": "q_referral", "3": "q_triage" },
      default_queue: "q_intake",
      priority: 0,
      enabled: true,
    },
  });
  check("fictional 555 number added", addRoute.ok, `${addRoute.status} ${JSON.stringify(addRoute.body).slice(0, 200)}`);
  const dropOld = await api(context, "POST", "/api/routing", { removeRoute: "+12028675300" });
  check("demo number removed", dropOld.ok, `${dropOld.status}`);

  const page = await context.newPage();
  await page.goto(ORIGIN + "/");
  await page.waitForSelector(".sheet", { timeout: 60000 });
  await navTo(page, "Setup");
  await openMenu(page);
  check("one number shown without picker", !(await page.locator(".menu-number-picker").count()));
  check(
    "main line label shown formatted",
    (await page.locator(".menu-section").innerText()).includes("Main line, +1 (415) 555-0190"),
  );
  check("left shows the caller message", (await page.locator(".menu-caller").innerText()).includes("4 second pause"));
  check("page has no role words", !/admin|supervisor/i.test(await page.locator(".menu-section").innerText()));
  check(
    "Publish is disabled with No changes until something is edited",
    (await page.getByRole("button", { name: "Publish", exact: true }).isDisabled()) &&
      (await page.locator(".menu-section").innerText()).includes("No changes"),
  );
  check(
    "Try it shows only the keypad before a press",
    !(await page.locator(".menu-test-trail").count()),
  );

  // Second tab loads the same rev before any change, for the stale 409 check.
  const page2 = await context.newPage();
  await page2.goto(ORIGIN + "/#setup/phone-menu");
  await openMenu(page2);

  await shot(page, "editor-1440");

  // Problems: empty greeting sits beside the field and blocks Publish.
  const greeting = page.locator("label").filter({ hasText: /^\s*Greeting/ }).locator("textarea");
  await greeting.fill("");
  await page.waitForFunction(() =>
    document.querySelector(".menu-problems")?.textContent?.includes("Write a greeting callers hear first."),
  );
  check("empty greeting blocks Publish", await page.getByRole("button", { name: "Publish", exact: true }).isDisabled());
  await shot(page, "problems-1440");
  await greeting.fill("Thank you for calling Fictional Care.");

  // Edit in place: key 3 words and where it leads.
  const key3 = page.locator(".menu-key-head").nth(2);
  await key3.click();
  await page.locator(".menu-key-head").nth(2).waitFor();
  check("key 3 opens in place", (await page.locator(".menu-key-head").nth(2).getAttribute("aria-expanded")) === "true");
  const keyText = await page.locator(".menu-key-fields").innerText();
  check("words field names the digit being pressed", keyText.includes("Words after “Press 3”"));
  const words = page.locator('.menu-key-fields input[data-action="words"]');
  await words.fill("Press 3 for referral help");
  check(
    "starting words with Press shows a non-blocking hint",
    (await page.locator(".menu-field-hint").innerText()).includes("The menu already says “Press 3”.") &&
      !(await page.getByRole("button", { name: "Publish", exact: true }).isDisabled()),
  );
  await words.fill("for referral help");
  check("hint hides once the words no longer start with Press", !(await page.locator(".menu-field-hint").count()));
  await page.locator(".menu-key-fields label").filter({ hasText: "Where it leads" }).locator("select").selectOption("line");
  await page.locator(".menu-key-fields label").filter({ hasText: /^\s*Line/ }).locator("select").selectOption("q_referral");
  check(
    "caller message updates while typing",
    (await page.locator(".menu-caller").innerText()).includes("3 for referral help"),
  );
  await shot(page, "editing-key-1440");
  await page.locator(".menu-key-head").nth(2).click();

  await page.getByRole("button", { name: "Press 3", exact: true }).click();
  const trail = page.locator(".menu-test-trail");
  await trail.waitFor();
  const trailText = (await trail.innerText()).replace(/\s+/g, " ");
  check(
    "try it shows the press and where key 3 ends",
    trailText.includes("Pressed 3") &&
      trailText.includes("Ends") &&
      trailText.includes("Goes to Billing"),
  );
  check("try it does not repeat the whole menu message", !trailText.includes("Thank you for calling Fictional Care."));
  await shot(page, "try-it-1440");
  await page.getByRole("button", { name: "Start over", exact: true }).click();
  check("Start over clears the try-it trail", !(await page.locator(".menu-test-trail").count()));
  await page.getByRole("button", { name: "Press 9", exact: true }).click();
  await trail.waitFor();
  const wrongText = (await trail.innerText()).replace(/\s+/g, " ");
  check(
    "wrong key shows the repeat state",
    wrongText.includes("Pressed 9") &&
      wrongText.includes("Caller hears again") &&
      wrongText.includes("That was not a valid choice.") &&
      !wrongText.includes("Ends"),
  );
  await shot(page, "try-it-wrong-key-1440");
  await page.getByRole("button", { name: "Start over", exact: true }).click();
  await page.getByRole("button", { name: "Say nothing", exact: true }).click();
  check(
    "say nothing shows the no-key line",
    (await trail.innerText()).includes("Said nothing") && (await trail.innerText()).includes("Goes to General Support"),
  );
  await page.getByRole("button", { name: "Start over", exact: true }).click();

  // Publish confirm names the caller-visible changes, then publishes.
  await page.locator(".menu-section").evaluate((el) => el.scrollIntoView({ block: "start" }));
  await page.getByRole("button", { name: "Publish", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.waitFor();
  const dialogText = (await dialog.innerText()).replace(/\s+/g, " ");
  check("publish confirm names key 3 change", dialogText.includes("Key 3 now goes to Billing."));
  check("publish confirm keeps old-menu note", dialogText.includes("Callers already in the menu keep the old one."));
  await shot(page, "publish-confirm-1440", { viewport: true });
  await dialog.getByRole("button", { name: "Publish version 2", exact: true }).click();
  await page.getByRole("dialog").waitFor({ state: "detached" });
  const status = page.locator(".menu-status");
  await status.waitFor();
  check(
    "publish says version 2 is live",
    (await status.innerText()).includes("Version 2 is live. New callers hear it now."),
  );
  check(
    "after publishing Publish is disabled with No changes",
    (await page.getByRole("button", { name: "Publish", exact: true }).isDisabled()) &&
      (await page.locator(".menu-section").innerText()).includes("No changes"),
  );

  // An arriving call gets the new menu saved on the call.
  const event = {
    data: {
      id: "evt-menu-browser-1",
      event_type: "call.initiated",
      payload: {
        call_control_id: "cc-menu-browser-1",
        direction: "incoming",
        from: CALLER,
        to: NUMBER,
      },
    },
  };
  const inbound = await api(context, "POST", "/api/telnyx/voice/webhook", event);
  check("arriving call accepted", inbound.ok, `${inbound.status} ${JSON.stringify(inbound.body).slice(0, 160)}`);
  const state = await api(context, "GET", "/api/state");
  const call = (state.body?.snapshot?.calls ?? []).find((item) => item.caller_number === CALLER);
  check("arriving call carries version 2", call?.menu_version === 2, JSON.stringify(call?.menu_version));
  check(
    "arriving call prompt has the new greeting and key words",
    String(call?.ivr_prompt || "").includes("Fictional Care") &&
      String(call?.ivr_prompt || "").includes("3 for referral help"),
  );
  await api(context, "POST", "/api/telnyx/voice/webhook", {
    data: {
      id: "evt-menu-browser-2",
      event_type: "call.hangup",
      payload: { call_control_id: "cc-menu-browser-1" },
    },
  });

  // Stale second tab keeps its text and gets the 409 sentence plus Reload.
  const greeting2 = page2.locator("label").filter({ hasText: /^\s*Greeting/ }).locator("textarea");
  await greeting2.fill("Unsaved text from the second tab.");
  await page2.getByRole("button", { name: "Save draft", exact: true }).click();
  const conflict = page2.locator(".menu-conflict");
  await conflict.waitFor();
  const conflictText = (await conflict.innerText()).replace(/\s+/g, " ");
  check("stale tab names who changed the menu", /Dana Reyes changed this menu\. Reload to see it\./.test(conflictText), conflictText);
  check("stale tab keeps typed text", (await greeting2.inputValue()) === "Unsaved text from the second tab.");
  check("stale tab never says saved", !(await page2.locator(".menu-status").count()));
  await conflict.getByRole("button", { name: "Reload", exact: true }).click();
  await page2.locator(".menu-conflict").waitFor({ state: "detached" });
  await page2.waitForFunction(() => {
    const field = document.querySelector(".menu-edit-fields textarea");
    return field && field.value === "Thank you for calling Fictional Care.";
  });
  check(
    "reload shows the published menu",
    (await greeting2.inputValue()) === "Thank you for calling Fictional Care.",
  );
  await page2.close();

  // Put back version 1 as version 3.
  const putBackRow = page.getByRole("button", { name: "Put back version 1", exact: true });
  await putBackRow.scrollIntoViewIfNeeded();
  await putBackRow.click();
  await page.getByRole("dialog").waitFor();
  await page.getByRole("dialog").getByRole("button", { name: "Put back version 1", exact: true }).click();
  await page.getByRole("dialog").waitFor({ state: "detached" });
  await page.waitForFunction(() =>
    document.querySelector(".menu-status")?.textContent?.includes("Version 3 is live. New callers hear it now."),
  );
  check("put back published version 3", true);
  await page.waitForFunction(() =>
    [...document.querySelectorAll(".menu-versions strong")].some((el) => /Version 3, live/.test(el.textContent)),
  );
  await shot(page, "versions-1440");

  // Put back stopped: the server refuses and the page lists fixes, nothing changed.
  await page.route("**/api/menus", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    const body = route.request().postDataJSON();
    if (body?.action !== "putBack") return route.continue();
    await route.fulfill({
      status: 400,
      contentType: "application/json",
      body: JSON.stringify({
        error: "Version 2 cannot go live.",
        problems: [
          { code: "missing_line", key: "3", message: "Key 3 goes to Billing, which was removed." },
        ],
      }),
    });
  });
  await page.getByRole("button", { name: "Put back version 2", exact: true }).click();
  await page.getByRole("dialog").waitFor();
  await page.getByRole("dialog").getByRole("button", { name: "Put back version 2", exact: true }).click();
  const stopped = page.locator(".menu-stopped");
  await stopped.waitFor();
  const stoppedText = (await stopped.innerText()).replace(/\s+/g, " ");
  check("put back stopped lists fixes", stoppedText.includes("Key 3 goes to Billing, which was removed."));
  check(
    "put back stopped says nothing changed",
    stoppedText.includes("Nothing live changed. Callers still hear version 3."),
  );
  check("put back stopped drops the old Not live mark", !stoppedText.includes("Not live"));
  const stoppedRow = await page.evaluate(() => {
    const item = [...document.querySelectorAll(".menu-versions li")].find((li) =>
      li.querySelector(".menu-stopped"),
    );
    return item?.querySelector("strong")?.textContent?.trim() || "";
  });
  check("put back stopped sits inside the matching version row", stoppedRow === "Version 2", stoppedRow);
  await shot(page, "put-back-stopped-1440");
  await stopped.getByRole("button", { name: "Close", exact: true }).click();
  await page.unroute("**/api/menus");

  // 375 px pass with every state and no wrapped button labels.
  await page.setViewportSize({ width: 375, height: 812 });
  await page.reload();
  await openMenu(page);
  check(
    "375 page shows formatted main line",
    (await page.locator(".menu-section").innerText()).includes("Main line, +1 (415) 555-0190"),
  );
  await shot(page, "editor-375");
  const greetingNarrow = page.locator("label").filter({ hasText: /^\s*Greeting/ }).locator("textarea");
  await greetingNarrow.fill("");
  await page.locator(".menu-problem").first().waitFor();
  await shot(page, "problems-375");
  await greetingNarrow.fill("Thank you for calling Fictional Care.");
  await page.locator(".menu-key-head").nth(1).click();
  await shot(page, "editing-key-375");
  await page.locator(".menu-key-head").nth(1).click();
  await page.getByRole("button", { name: "Press 1", exact: true }).click();
  await page.locator(".menu-test-trail").waitFor();
  await shot(page, "try-it-375");
  await page.getByRole("button", { name: "Start over", exact: true }).click();
  await page.getByRole("button", { name: "Press 9", exact: true }).click();
  await page.locator(".menu-test-trail").waitFor();
  check(
    "375 wrong key shows the repeat state",
    (await page.locator(".menu-test-trail").innerText()).includes("Caller hears again"),
  );
  await shot(page, "try-it-wrong-key-375");
  await page.getByRole("button", { name: "Start over", exact: true }).click();
  const wrapped = await page.evaluate(() =>
    [...document.querySelectorAll(".menu-section button")]
      .filter((el) => !el.classList.contains("menu-key-head") && el.offsetParent)
      .map((el) => ({ text: el.innerText.trim(), h: Math.round(el.getBoundingClientRect().height) }))
      .filter((item) => item.h > 46),
  );
  check("no button label wraps at 375 px", wrapped.length === 0, JSON.stringify(wrapped));
  await page.locator(".menu-section").evaluate((el) => el.scrollIntoView({ block: "start" }));
  await page.getByRole("button", { name: "Publish", exact: true }).click();
  await page.getByRole("dialog").waitFor();
  await shot(page, "publish-confirm-375", { viewport: true });
  await page.getByRole("dialog").getByRole("button", { name: "Cancel", exact: true }).click();
  await page.getByRole("dialog").waitFor({ state: "detached" });
  await shot(page, "versions-375");
  await page.route("**/api/menus", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    const body = route.request().postDataJSON();
    if (body?.action !== "putBack") return route.continue();
    await route.fulfill({
      status: 400,
      contentType: "application/json",
      body: JSON.stringify({
        error: "Version 2 cannot go live.",
        problems: [
          { code: "missing_line", key: "3", message: "Key 3 goes to Billing, which was removed." },
        ],
      }),
    });
  });
  const backBtn = page.getByRole("button", { name: "Put back version 2", exact: true });
  await backBtn.scrollIntoViewIfNeeded();
  await backBtn.click();
  await page.getByRole("dialog").waitFor();
  await page.getByRole("dialog").getByRole("button", { name: "Put back version 2", exact: true }).click();
  await page.locator(".menu-stopped").waitFor();
  await page.locator(".menu-stopped").scrollIntoViewIfNeeded();
  await shot(page, "put-back-stopped-375");
  await page.locator(".menu-stopped").getByRole("button", { name: "Close", exact: true }).click();
  await page.unroute("**/api/menus");

  // Keyboard-only pass on the real page: edit a field, open a key, Escape a dialog.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(ORIGIN + "/#setup/phone-menu");
  await openMenu(page);
  const greetingKey = page.locator("label").filter({ hasText: /^\s*Greeting/ }).locator("textarea");
  await greetingKey.focus();
  await page.keyboard.type(" Keyboard");
  check("keyboard types in Greeting", (await greetingKey.inputValue()).endsWith("Keyboard"));
  let tabs = 0;
  for (; tabs < 12; tabs += 1) {
    if (await page.evaluate(() => document.activeElement?.classList?.contains("menu-key-head"))) break;
    await page.keyboard.press("Tab");
  }
  check("keyboard reaches a key row", tabs < 12);
  await page.keyboard.press("Enter");
  check("keyboard opens the key", (await page.locator(".menu-key-head").nth(0).getAttribute("aria-expanded")) === "true");
  let wordField = false;
  for (let i = 0; i < 10; i += 1) {
    if (
      await page.evaluate(
        () => document.activeElement?.getAttribute("data-action") === "words" || document.activeElement?.type === "text",
      )
    ) {
      wordField = true;
      break;
    }
    await page.keyboard.press("Tab");
  }
  check("keyboard reaches the words field", wordField);
  await page.keyboard.type(" today");
  await page.keyboard.press("Escape");
  // Open Publish by keyboard from the greeting field path: focus it, Enter, Escape.
  const publish = page.getByRole("button", { name: "Publish", exact: true });
  await publish.focus();
  await page.keyboard.press("Enter");
  await page.getByRole("dialog").waitFor();
  const focusInDialog = await page.evaluate(() => Boolean(document.activeElement?.closest(".menu-dialog")));
  check("keyboard opens Publish dialog with focus inside", focusInDialog);
  await page.keyboard.press("Escape");
  await page.getByRole("dialog").waitFor({ state: "detached" });
  check(
    "Escape closes the dialog and returns focus",
    await page.evaluate(() => document.activeElement?.innerText?.trim() === "Publish"),
  );

  // Supervisor's read-only page: real server session returns canEdit false.
  const supContext = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    reducedMotion: "reduce",
  });
  const signIn = await api(supContext, "POST", "/api/auth/sign-in", {
    username: supervisor.username,
    password: added.body.temp_password,
  });
  check("supervisor signed in", signIn.ok, `${signIn.status} ${JSON.stringify(signIn.body).slice(0, 160)}`);
  const changed = await api(supContext, "POST", "/api/auth/change-password", {
    new_password: supervisor.password,
  });
  check("supervisor password set", changed.ok, `${changed.status} ${JSON.stringify(changed.body).slice(0, 160)}`);
  const supMenus = await api(supContext, "GET", "/api/menus");
  check(
    "supervisor gets canEdit false from the server",
    supMenus.ok && supMenus.body?.canEdit === false,
    JSON.stringify(supMenus.body?.canEdit),
  );
  const supPage = await supContext.newPage();
  supPage.on("pageerror", (error) => pageErrors.push(String(error.message || error)));
  supPage.setDefaultTimeout(20000);
  await supPage.goto(ORIGIN + "/");
  await supPage.waitForSelector(".sheet", { timeout: 60000 });
  // Setup navigation for supervisors lives in another branch; hold auth polls
  // still so the test driver's Setup view is not reset by a fresh access object.
  await supPage.evaluate(() => {
    const realFetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const url = typeof input === "string" ? input : input?.url || "";
      if (url.includes("/api/auth/me")) return new Promise(() => {});
      return realFetch(input, init);
    };
  });
  const opened = await supPage.evaluate(() => {
    const host = document.querySelector("main");
    const key = Object.keys(host || {}).find((name) => name.startsWith("__reactFiber$"));
    let fiber = key ? host[key] : null;
    while (fiber) {
      let hook = fiber.memoizedState;
      while (hook && typeof hook === "object" && "memoizedState" in hook) {
        if (hook.memoizedState === "work" && typeof hook.queue?.dispatch === "function") {
          hook.queue.dispatch("setup");
          return true;
        }
        hook = hook.next;
      }
      fiber = fiber.return;
    }
    return false;
  });
  check("supervisor Setup view opened for read-only check", opened);
  await supPage.waitForSelector(".setup-sections", { timeout: 20000 });
  await supPage.click('.setup-sections a[href="#setup/phone-menu"]');
  await supPage.waitForSelector(".menu-readonly-line", { timeout: 60000 });
  await openMenu(supPage);
  const roText = (await supPage.locator(".menu-section").innerText()).replace(/\s+/g, " ");
  check("read-only copy says cannot change", roText.includes("You can look at the menu but not change it."));
  check("read-only page does not say updates as you type", !roText.includes("Updates as you type") && roText.includes("A wrong key says"));
  check("read-only page has no role words", !/admin|supervisor/i.test(roText));
  check("read-only page has no edit controls", (await supPage.locator(".menu-section textarea").count()) === 0);
  check("read-only page has no Save or Publish", (await supPage.getByRole("button", { name: /Save draft|Discard draft|Publish$|Add key/ }).count()) === 0);
  check("read-only page offers View but no Put back", (await supPage.getByRole("button", { name: /^View version/ }).count()) > 0 && (await supPage.getByRole("button", { name: /^Put back/ }).count()) === 0);
  check("read-only page has Try it and Versions", roText.includes("Try it") && roText.includes("Versions"));
  check("read-only copy names the current live version", roText.includes("Version 3, live"));
  await supPage.getByRole("button", { name: "Press 1", exact: true }).click();
  await supPage.locator(".menu-test-trail").waitFor();
  check(
    "read-only try it works",
    (await supPage.locator(".menu-test-trail").innerText()).includes("Ends"),
  );
  await shot(supPage, "readonly-1440");
  await supPage.setViewportSize({ width: 375, height: 812 });
  await shot(supPage, "readonly-375");
  await supContext.close();

  // Second 555 number: the picker appears and switches menus at both widths.
  const addSecond = await api(context, "POST", "/api/routing", {
    route: {
      phone_number: "+14155550191",
      label: "Referral line",
      queue_map: { "1": "q_intake", "2": "q_referral", "3": "q_triage" },
      default_queue: "q_referral",
      priority: 1,
      enabled: true,
    },
  });
  check("second fictional 555 number added", addSecond.ok, `${addSecond.status} ${JSON.stringify(addSecond.body).slice(0, 200)}`);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(ORIGIN + "/#setup/phone-menu");
  await page.reload();
  await openMenu(page);
  const picker = page.locator(".menu-number-picker select");
  await picker.waitFor();
  const pickerOptions = await picker.locator("option").allInnerTexts();
  check(
    "picker lists both formatted numbers",
    pickerOptions.some((item) => item.includes("Main line, +1 (415) 555-0190")) &&
      pickerOptions.some((item) => item.includes("Referral line, +1 (415) 555-0191")),
    JSON.stringify(pickerOptions),
  );
  await picker.selectOption("+14155550191");
  check(
    "picker switches to the second number",
    (await picker.locator("option:checked").innerText()).includes("Referral line, +1 (415) 555-0191") &&
      (await page.locator(".menu-key-head").count()) > 0,
  );
  await shot(page, "second-number-picker-1440");
  await page.setViewportSize({ width: 375, height: 812 });
  await page.reload();
  await openMenu(page);
  const pickerNarrow = page.locator(".menu-number-picker select");
  await pickerNarrow.waitFor();
  await pickerNarrow.selectOption("+14155550191");
  check(
    "375 picker switches to the second number",
    (await pickerNarrow.locator("option:checked").innerText()).includes("Referral line, +1 (415) 555-0191"),
  );
  await shot(page, "second-number-picker-375");

  check("no page errors", pageErrors.length === 0, pageErrors.join(" | "));
  console.log(`PASS ${checks.length} checks, ${BUSY === "0" ? "CC_BUSY_LINES=0" : "CC_BUSY_LINES=1"}, shots in ${SHOTS}`);
}

run()
  .catch((error) => {
    console.error(error?.stack || error);
    try {
      if (fs.existsSync(logPath)) {
        const tail = fs.readFileSync(logPath, "utf8").split("\n").slice(-40).join("\n");
        console.error("--- next.log tail ---\n" + tail);
      }
    } catch {}
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      if (browser) await browser.close();
    } catch {}
    await stopServer();
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {}
  });
