const { chromium } = require("playwright-core");
const fs = require("fs");
const origin = process.env.WORKSPACE_ORIGIN || "http://127.0.0.1:3105";
const width = Number(process.env.WORKSPACE_WIDTH || 1440);
const height = Number(process.env.WORKSPACE_HEIGHT || (width <= 375 ? 812 : 900));
const theme = process.env.WORKSPACE_THEME || "";
const wantSignIn = process.env.WORKSPACE_SIGNIN === "1";

const ACCOUNTS = {
  agt_maya: [process.env.WORKSPACE_USERNAME || "maya", process.env.WORKSPACE_PASSWORD || "day-agent-pass-1"],
  agt_luis: ["luis", "day-agent-pass-2"],
  agt_priya: ["priya", "day-agent-pass-3"],
};
// Shared page setup for the workspace checks: viewport/theme matrix choices,
// and a real person sign-in when the server runs with sign-in on.
async function prepare(page, { initScript, agent } = {}) {
  if (initScript) await page.addInitScript(initScript.fn, initScript.arg);
  if (theme) {
    await page.addInitScript((value) => {
      try {
        localStorage.setItem("cc-theme", value);
      } catch {}
    }, theme);
  }
  if (wantSignIn) {
    const [username, password] = (agent && ACCOUNTS[agent]) || [
      process.env.WORKSPACE_USERNAME,
      process.env.WORKSPACE_PASSWORD,
    ];
    const response = await page.request.post(origin + "/api/auth/sign-in", {
      data: { username, password },
    });
    if (!response.ok()) {
      throw Error(
        "Sign-in failed: " + response.status() + " " + (await response.text()).slice(0, 160),
      );
    }
  }
}
// /api/state answers {reload:true,pageVersion} unless the caller sends the
// page build version. Read that version from the first answer and retry, so
// checks work on any dev or built server without hardcoding the version.
async function readState(fetcher, path = "/api/state") {
  let data = await (await fetcher(origin + path)).json();
  if (data && data.reload && data.pageVersion) {
    data = await (
      await fetcher(origin + path, {
        headers: { "x-cc-page-version": data.pageVersion },
      })
    ).json();
  }
  return data;
}
const getState = (p, path = "/api/state") =>
  readState((url, options) => p.request.get(url, options), path);
async function open(options = {}) {
  const b = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH,
  });
  const p = await b.newPage({
    viewport: { width, height },
    reducedMotion: "reduce",
  });
  p.setDefaultTimeout(15000);
  p.on("pageerror", () => {
    process.exitCode = 1;
    console.error("Page error");
  });
  await p.route("**/*", (r) => {
    const u = new URL(r.request().url());
    if (u.origin !== origin || u.pathname.startsWith("/api/test-desk/")) {
      process.exitCode = 1;
      console.error("Unexpected network destination");
      return r.abort();
    }
    return r.continue();
  });
  await prepare(p, {
    agent: options.agent,
    initScript: {
      fn: () => {
        window.RTCPeerConnection = class {
          constructor() {
            throw new Error("browser media attempted");
          }
        };
      },
    },
  });
  const data = await getState(p);
  if (data.mode !== "demo" || data.apiKeyConfigured !== false) {
    await b.close();
    throw Error("Requires an isolated fixture server");
  }
  return { p, b };
}
async function shot(p, file, scan = true) {
  await p.evaluate(() => document.fonts.ready);
  await p.waitForTimeout(180);
  fs.mkdirSync(require("node:path").dirname(file), { recursive: true });
  await p.screenshot({ path: file + ".png", fullPage: true });
  let issues = [];
  if (scan) {
    if (!(await p.evaluate(() => !!window.axe)))
      await p.addScriptTag({ path: require.resolve("axe-core/axe.min.js") });
    issues = await p.evaluate(async () =>
      (
        await axe.run(document, {
          runOnly: {
            type: "tag",
            values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"],
          },
        })
      ).violations.map((v) => [
        v.id,
        v.nodes.length,
        v.nodes[0].target,
        v.nodes[0].failureSummary,
      ]),
    );
    fs.writeFileSync(file + ".json", JSON.stringify(issues, null, 2));
  }
  if (
    issues.length ||
    (await p.evaluate(() =>
      [document.documentElement, ...document.querySelectorAll("main, header, .worklist")].some(
        (e) => e.scrollWidth > e.clientWidth + 1,
      ),
    ))
  )
    process.exitCode = 1;
  console.log(
    file,
    await p.evaluate(() => [
      document.documentElement.scrollWidth - innerWidth,
      document.body.scrollHeight,
    ]),
    issues.map((v) => v.slice(0, 2)),
  );
}
module.exports = { open, shot, origin, getState, readState, prepare, viewport: { width, height }, theme, wantSignIn, ACCOUNTS };
