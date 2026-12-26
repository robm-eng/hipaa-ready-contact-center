// Browser regression for the Reports screens and call lists. Needs a demo
// server with 30 days of reports-demo data and person-login accounts (see
// README.md). Run with WORKSPACE_ORIGIN set to that server.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");

const origin = process.env.WORKSPACE_ORIGIN || "http://127.0.0.1:3105";
const executablePath = process.env.CHROMIUM_PATH;
const SUPERVISOR = {
  user: process.env.REPORTS_SUPERVISOR_USER || "maya",
  password: process.env.REPORTS_SUPERVISOR_PASSWORD || "maya-password-1",
  staffId: "agt_maya",
};
const AGENT = {
  user: process.env.REPORTS_AGENT_USER || "agent",
  password: process.env.REPORTS_AGENT_PASSWORD || "agent-password-1",
};

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fmtDuration(seconds) {
  if (typeof seconds !== "number" || !Number.isFinite(seconds)) return "—";
  const total = Math.max(0, Math.round(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const p = (n) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${p(m)}:${p(s)}` : `${p(m)}:${p(s)}`;
}
function fmtPercent(value) {
  return typeof value === "number" && Number.isFinite(value)
    ? `${Math.round(value)}%`
    : "—";
}
function fmtCount(value) {
  return typeof value === "number" && Number.isFinite(value)
    ? String(value)
    : "—";
}
function expectedCount(data, scope) {
  const rows = data.totalRows;
  const calls =
    typeof data.totalCalls === "number" ? data.totalCalls : rows;
  if (String(scope).startsWith("person:")) {
    const head = `${fmtCount(calls)} ${calls === 1 ? "call" : "calls"}`;
    return rows !== calls
      ? `${head} · ${fmtCount(rows)} parts`
      : head;
  }
  return `${fmtCount(rows)} ${rows === 1 ? "call" : "calls"}`;
}
function displayFor(kind, measure, obj) {
  if (kind === "Outcomes") return fmtCount(obj.count);
  if (kind === "By line") {
    if (measure === "offered") return fmtCount(obj.offered);
    if (measure === "answered") return fmtCount(obj.answered);
    if (measure === "abandoned") return fmtPercent(obj.abandonedPct);
    if (measure === "inGoal") return fmtPercent(obj.inGoalPct);
    if (measure === "averageWait") return fmtDuration(obj.averageWait);
    if (measure === "averageHandle") return fmtDuration(obj.averageHandle);
  }
  if (kind === "By person") {
    if (measure === "calls") return fmtCount(obj.calls);
    if (measure === "averageHandle") return fmtDuration(obj.averageHandle);
    if (measure === "averageWrap") return fmtDuration(obj.averageWrap);
    if (measure === "timeOnCalls") return fmtPercent(obj.timeOnCallsPct);
  }
  throw new Error(`Unknown display ${kind} ${measure}`);
}

const LINE_LABELS = {
  Offered: "offered",
  Answered: "answered",
  Abandoned: "abandoned",
  "In 30s": "inGoal",
  "Average wait": "averageWait",
  "Average handle": "averageHandle",
};
const PERSON_LABELS = {
  Calls: "calls",
  "Average handle": "averageHandle",
  "Average wrap-up": "averageWrap",
  "Time on calls": "timeOnCalls",
};
const MEASURE_LABELS = {
  offered: "Offered",
  answered: "Answered",
  abandoned: "Abandoned",
  inGoal: "In 30s",
  averageWait: "Average wait",
  averageHandle: "Average handle",
  calls: "Calls",
  averageWrap: "Average wrap-up",
  timeOnCalls: "Time on calls",
};
const AVERAGES = new Set(["averageWait", "averageHandle", "averageWrap"]);
const PERCENTS = new Set(["inGoal", "timeOnCalls"]);
const COUNTS = new Set(["offered", "answered", "calls"]);

async function readState(context) {
  let response = await context.request.get(origin + "/api/state");
  let data = await response.json();
  if (data && data.reload && data.pageVersion) {
    response = await context.request.get(origin + "/api/state", {
      headers: { "x-cc-page-version": data.pageVersion },
    });
    data = await response.json();
  }
  return data;
}

async function newPage(browser, { viewport, net } = {}) {
  const context = await browser.newContext({
    viewport: viewport || { width: 1440, height: 900 },
    reducedMotion: "reduce",
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  const bad = [];
  const requests = [];
  page.on("pageerror", (error) =>
    errors.push("pageerror: " + error.message),
  );
  const expectedAuthCheck = (url, status) =>
    status === 401 && /\/api\/auth\/(me|session)\b/.test(url);
  page.on("console", (message) => {
    if (message.type() !== "error") return;
    const location = message.location()?.url || "";
    if (
      expectedAuthCheck(location, 401) &&
      /401/.test(message.text())
    )
      return;
    errors.push("console: " + message.text());
  });
  page.on("response", (response) => {
    if (
      response.status() >= 400 &&
      !expectedAuthCheck(response.url(), response.status())
    )
      bad.push(`${response.status()} ${response.url()}`);
  });
  page.on("request", (request) =>
    requests.push({
      method: request.method(),
      url: request.url(),
      at: Date.now(),
    }),
  );
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin || url.pathname.startsWith("/api/test-desk/")) {
      errors.push("unexpected request " + url.origin + url.pathname);
      return route.abort();
    }
    if (
      net?.delay30d &&
      url.pathname === "/api/reports" &&
      url.searchParams.get("period") === "30d"
    ) {
      await sleep(900);
      net.delayed30d = (net.delayed30d || 0) + 1;
    }
    return route.continue();
  });
  await page.addInitScript(() => {
    window.RTCPeerConnection = class {
      constructor() {
        throw new Error("browser media attempted");
      }
    };
  });
  return { context, page, errors, bad, requests };
}

async function signIn(page, account) {
  await page.goto(origin + "/", { waitUntil: "domcontentloaded" });
  await page.locator("input[name=username]").waitFor({ state: "visible" });
  await page.fill("input[name=username]", account.user);
  await page.fill("input[name=password]", account.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.locator(".cc main").waitFor({ timeout: 30000 });
  await page.waitForFunction(
    () => !!document.querySelector('nav[aria-label="Pages"]'),
    null,
    { timeout: 20000 },
  );
}

async function waitSummary(page, period) {
  await page.waitForFunction(
    (wanted) => {
      const root = document.querySelector(".reports");
      if (!root || root.classList.contains("reports-list")) return false;
      if (root.querySelector(".reports-loading")) return false;
      const select = document.querySelector(
        '.reports-toolbar select[aria-label="Period"]',
      );
      if (!select || select.value !== wanted) return false;
      if (root.querySelector('[role="alert"]')) return false;
      return (
        root.querySelectorAll(".reports-sticky tbody tr").length > 0 ||
        root.innerText.includes("No calls in this period.")
      );
    },
    period,
    { timeout: 20000 },
  );
  await sleep(80);
}

async function showSummary(page, period) {
  await page.evaluate((value) => {
    location.hash = `#reports?period=${value}`;
  }, period);
  await waitSummary(page, period);
}

async function waitList(page, measure, scope, pageNo = null) {
  await page.waitForFunction(
    ({ m, s, pg }) => {
      const root = document.querySelector(".reports-list");
      if (!root || root.querySelector(".reports-loading")) return false;
      if (!root.querySelector(".reports-count strong")) return false;
      if (root.querySelector('[role="alert"]')) return false;
      const query = new URLSearchParams(location.hash.split("?")[1] || "");
      if (m && query.get("measure") !== m) return false;
      if (s && query.get("scope") !== s) return false;
      if (pg !== null && (query.get("page") || "1") !== String(pg))
        return false;
      return true;
    },
    { m: measure, s: scope, pg: pageNo },
    { timeout: 20000 },
  );
  await sleep(80);
}

async function waitListReady(page) {
  await page.waitForFunction(
    () => {
      const root = document.querySelector(".reports-list");
      if (!root || root.querySelector(".reports-loading")) return false;
      if (!root.querySelector(".reports-count strong")) return false;
      if (root.querySelector('[role="alert"]')) return false;
      return !!root.querySelector("table tbody tr");
    },
    null,
    { timeout: 20000 },
  );
  await sleep(80);
}

async function backToSummary(page, period) {
  await page
    .getByRole("button", { name: "Back to reports", exact: true })
    .click();
  await waitSummary(page, period);
}

async function clickSummaryLabel(page, label) {
  return page.evaluate((wanted) => {
    const button = [...document.querySelectorAll(".reports button.rowlink")].find(
      (candidate) => candidate.getAttribute("aria-label") === wanted,
    );
    if (!button) return false;
    button.click();
    return true;
  }, label);
}

async function clickSummaryPrefix(page, prefix) {
  return page.evaluate((wanted) => {
    const button = [...document.querySelectorAll(".reports button.rowlink")].find(
      (candidate) =>
        (candidate.getAttribute("aria-label") || "").startsWith(wanted),
    );
    if (!button) return null;
    const label = button.getAttribute("aria-label");
    button.click();
    return label;
  }, prefix);
}

async function enableRinger(page) {
  const enable = page.getByRole("button", { name: "Turn on", exact: true });
  if (await enable.count()) {
    const visible = await enable.first().isVisible();
    if (!visible) {
      await page.getByRole("button", { name: "Ringer", exact: true }).click();
    }
    await enable.first().click();
    await page
      .waitForFunction(
        () => {
          const audio = document.querySelector("audio");
          return audio && audio.paused;
        },
        null,
        { timeout: 5000 },
      )
      .catch(() => {});
  }
}

async function finishWrap(page) {
  const finish = page.getByRole("button", { name: "Finish wrap-up", exact: true });
  await finish.waitFor();
  await page.getByRole("radio", { name: "Resolved", exact: true }).check();
  await finish.click();
  await page
    .locator('input[placeholder*="Phone"], input[aria-label="Phone number or contact"]')
    .first()
    .waitFor()
    .catch(() => {});
  await page
    .getByRole("button", { name: "Finish wrap-up", exact: true })
    .waitFor({ state: "detached" })
    .catch(() => {});
}

async function queuedCalls(context) {
  const state = await readState(context);
  return (state.snapshot?.calls ?? []).filter(
    (call) => call.state === "queued",
  );
}

async function waitForNewOffer(context, beforeIds) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const queued = await queuedCalls(context);
    const fresh = queued.find((call) => !beforeIds.includes(call.id));
    if (fresh) return fresh;
    await sleep(100);
  }
  throw new Error("timed out waiting for a new queued call");
}

async function cleanLeftoverQueued(context) {
  const state = await readState(context);
  for (const call of (state.snapshot?.calls ?? []).filter(
    (item) => item.state === "queued",
  )) {
    await context.request.post(
      origin + "/api/calls/" + encodeURIComponent(call.id),
      { data: { action: "hangup" } },
    );
  }
}

function rowsMatching(requests, method, fragment) {
  return requests.filter(
    (request) =>
      request.method === method && request.url.includes(fragment),
  );
}

(async () => {
  const browser = await chromium.launch({
    executablePath,
    args: ["--autoplay-policy=no-user-gesture-required"],
  });
  let maya;
  let agentPage;
  try {
    const net = { delay30d: false, delayed30d: 0 };
    maya = await newPage(browser, { net });
    const { page, context } = maya;

    await signIn(page, SUPERVISOR);
    const state = await readState(context);
    assert.equal(state.mode, "demo", "requires a demo server");
    assert.equal(state.apiKeyConfigured, false, "no Telnyx key expected");
    const startPicker = page.locator('select[aria-label="Agent"]');
    if (await startPicker.count()) {
      await startPicker.selectOption(SUPERVISOR.staffId).catch(() => {});
      await sleep(150);
    }
    await enableRinger(page);

    // ---------- Layout at 1440 ----------
    await showSummary(page, "30d");
    const layout = await page.evaluate(() => {
      const h1 = document.querySelector(".cc main > .page-head > h1");
      const root = document.querySelector(".reports");
      const toolbar = document.querySelector(".reports-toolbar");
      const content = document.querySelector(".reports .reports-sticky");
      const wrap = document.querySelector(".reports-sticky");
      const table = wrap.querySelector("table");
      const rows = [...table.querySelectorAll("tbody tr")];
      const firstTh = rows[0].querySelector("th");
      const secondTh = rows[1].querySelector("th");
      const secondTd = rows[1].querySelector("td");
      const align = [];
      document.querySelectorAll(".reports .section").forEach((section) => {
        const sectionTable = section.querySelector("table");
        if (!sectionTable) return;
        const headers = [...sectionTable.querySelectorAll("thead th")];
        headers.forEach((th, index) => {
          if (index === 0) return;
          const button = sectionTable.querySelector(
            `tbody tr:first-child td:nth-child(${index + 1}) button`,
          );
          if (!button) return;
          const cell = button.closest("td");
          const thStyle = getComputedStyle(th);
          const tdStyle = getComputedStyle(cell);
          const thRect = th.getBoundingClientRect();
          const tdRect = cell.getBoundingClientRect();
          const buttonRect = button.getBoundingClientRect();
          align.push({
            section: section.querySelector("h2")?.textContent.trim(),
            col: th.textContent.trim(),
            thDelta:
              thRect.right - parseFloat(thStyle.paddingRight) - buttonRect.right,
            tdDelta:
              tdRect.right - parseFloat(tdStyle.paddingRight) - buttonRect.right,
          });
        });
      });
      const numberButtons = [
        ...document.querySelectorAll(".reports td.num button.rowlink"),
      ];
      const rects = numberButtons.map((button) => button.getBoundingClientRect());
      return {
        h1Left: h1.getBoundingClientRect().left,
        h1Right: h1.getBoundingClientRect().right,
        h1Top: h1.getBoundingClientRect().top,
        h1Bottom: h1.getBoundingClientRect().bottom,
        rootLeft: content.getBoundingClientRect().left,
        rootRight: content.getBoundingClientRect().right,
        toolbarLeft: toolbar.getBoundingClientRect().left,
        toolbarRight: toolbar.getBoundingClientRect().right,
        toolbarTop: toolbar.getBoundingClientRect().top,
        toolbarBottom: toolbar.getBoundingClientRect().bottom,
        periodSelect: !!toolbar.querySelector('select[aria-label="Period"]'),
        exportVisible: !!document.querySelector(".reports-export"),
        firstThBorder: getComputedStyle(firstTh).borderTopWidth,
        secondThBorder: getComputedStyle(secondTh).borderTopWidth,
        secondThStyle: getComputedStyle(secondTh).borderTopStyle,
        secondTdBorder: getComputedStyle(secondTd).borderTopWidth,
        docOverflow: document.documentElement.scrollWidth - innerWidth,
        align,
        minWidth: rects.length ? Math.min(...rects.map((r) => r.width)) : 0,
        minHeight: rects.length ? Math.min(...rects.map((r) => r.height)) : 0,
        buttonCount: numberButtons.length,
      };
    });
    check(
      "layout aligns with the page heading and has no .page wrapper",
      Math.abs(layout.rootLeft - layout.h1Left) <= 1 &&
        Math.abs(layout.toolbarRight - layout.rootRight) <= 1,
      `content ${layout.rootLeft.toFixed(1)}-${layout.rootRight.toFixed(1)}, h1 left ${layout.h1Left.toFixed(1)}, toolbar right ${layout.toolbarRight.toFixed(1)}`,
    );
    check(
      "period toolbar sits on one row at the title's right",
      layout.toolbarTop <= layout.h1Bottom - 2 &&
        layout.toolbarBottom >= layout.h1Top + 2 &&
        layout.toolbarLeft >= layout.h1Right + 8 &&
        layout.periodSelect &&
        layout.exportVisible,
      `h1 ${layout.h1Top.toFixed(1)}-${layout.h1Bottom.toFixed(1)} x ${layout.h1Left.toFixed(1)}-${layout.h1Right.toFixed(1)}, toolbar ${layout.toolbarTop.toFixed(1)}-${layout.toolbarBottom.toFixed(1)} x ${layout.toolbarLeft.toFixed(1)}-${layout.toolbarRight.toFixed(1)}`,
    );
    check(
      "row lines span the table and the second row keeps its border",
      layout.firstThBorder === "0px" &&
        layout.secondThBorder === "1px" &&
        layout.secondThStyle === "solid" &&
        layout.secondTdBorder === "1px",
      `${layout.firstThBorder}/${layout.secondThBorder}/${layout.secondTdBorder}`,
    );
    const maxThDelta = Math.max(
      ...layout.align.map((item) => Math.abs(item.thDelta)),
    );
    const maxTdDelta = Math.max(
      ...layout.align.map((item) => Math.abs(item.tdDelta)),
    );
    check(
      "number headers and values align to the same right edge",
      layout.align.length > 0 && maxThDelta <= 1 && maxTdDelta <= 1,
      `${layout.align.length} columns, max header ${maxThDelta.toFixed(2)}px, cell ${maxTdDelta.toFixed(2)}px`,
    );
    check(
      "number buttons keep a 24px press area",
      layout.buttonCount > 0 &&
        layout.minWidth >= 24 &&
        layout.minHeight >= 24,
      `${layout.buttonCount} buttons, min ${layout.minWidth.toFixed(1)}x${layout.minHeight.toFixed(1)}`,
    );
    check(
      "no horizontal overflow at 1440",
      layout.docOverflow <= 1,
      String(layout.docOverflow),
    );

    // ---------- Call list day, start time and spacing at 1440 ----------
    await page.evaluate(() => {
      location.hash =
        "#reports?period=7d&measure=answered&scope=line:q_intake";
    });
    await waitList(page, "answered", "line:q_intake");
    const listCheck = await page.evaluate(async () => {
      const data = await (
        await fetch("/api/reports/calls?period=7d&measure=answered&scope=line:q_intake&page=1")
      ).json();
      const expectedDate = (at) => {
        const date = new Date(at);
        const day = new Intl.DateTimeFormat("en-US", {
          timeZone: data.zone,
          month: "short",
          day: "numeric",
        }).format(date);
        const time = new Intl.DateTimeFormat("en-US", {
          timeZone: data.zone,
          hour: "numeric",
          minute: "2-digit",
          hour12: true,
        }).format(date);
        return `${day}, ${time}`.replace(/\s+/g, " ");
      };
      const rows = [...document.querySelectorAll(".reports-list tbody tr")];
      const datesMatch = rows.every((row, index) => {
        const shown = row.querySelector("td")?.textContent.trim();
        const expected = data.rows[index]?.startedAt
          ? expectedDate(data.rows[index].startedAt)
          : null;
        return expected && shown === expected;
      });
      const first = rows[0];
      const cells = [...first.children];
      const textRect = (cell) => {
        const range = document.createRange();
        range.selectNodeContents(cell);
        return range.getBoundingClientRect();
      };
      const handle = cells[5];
      const result = cells[6];
      const open = cells[cells.length - 1].querySelector("button");
      const back = [...document.querySelectorAll(".reports-toolbar button")].find(
        (button) => button.textContent.trim() === "Back to reports",
      );
      const wrap = document.querySelector(".reports-list .reports-table-wrap");
      const handleRect = textRect(handle);
      const resultRect = textRect(result);
      return {
        zone: data.zone,
        datesMatch,
        sample: first.querySelector("td")?.textContent.trim(),
        datePattern: rows.every((row) =>
          /^[A-Z][a-z]{2} \d{1,2}, \d{1,2}:\d{2} (AM|PM)$/.test(
            row.querySelector("td")?.textContent.trim() || "",
          ),
        ),
        gap: resultRect.left - handleRect.right,
        openRight: open.getBoundingClientRect().right,
        backRight: back.getBoundingClientRect().right,
        wrapRight: wrap.getBoundingClientRect().right,
        docOverflow: document.documentElement.scrollWidth - innerWidth,
      };
    });
    check(
      "call list shows the day and start time in the report zone",
      listCheck.datesMatch && listCheck.datePattern && listCheck.zone === "America/New_York",
      `${listCheck.sample} (${listCheck.zone}), ${listCheck.datesMatch ? "all rows match" : "mismatch"}`,
    );
    check(
      "text after a number column keeps a clear gap",
      listCheck.gap >= 20,
      `Handle to Final result gap ${listCheck.gap.toFixed(1)}px`,
    );
    check(
      "Open call keeps a 6px focus-ring gap inside the right edge; Back is flush right",
      Math.abs(listCheck.backRight - listCheck.wrapRight) <= 1 &&
        Math.abs(listCheck.openRight + 6 - listCheck.wrapRight) <= 1.5 &&
        listCheck.docOverflow <= 1,
      `open ${listCheck.openRight.toFixed(1)}, back ${listCheck.backRight.toFixed(1)}, wrap ${listCheck.wrapRight.toFixed(1)}, overflow ${listCheck.docOverflow}`,
    );

    // ---------- Narrow layout and focus ring at 375 ----------
    await page.setViewportSize({ width: 375, height: 812 });
    await showSummary(page, "7d");
    await sleep(150);
    const narrow = await page.evaluate(() => {
      const outcomes = document.querySelector(".reports-outcomes");
      const wrap = outcomes?.querySelector(".reports-table-wrap") || outcomes;
      const wrapperRect = wrap?.getBoundingClientRect();
      const lastButton = outcomes?.querySelector(
        "tbody tr:last-child td:last-child button",
      );
      const buttonRect = lastButton?.getBoundingClientRect();
      const td = lastButton?.closest("td");
      const sticky = document.querySelector(".reports-sticky");
      const table = sticky?.querySelector("table");
      return {
        docOverflow: document.documentElement.scrollWidth - innerWidth,
        outcomesWidth: outcomes?.getBoundingClientRect().width || 0,
        outcomesScroll: wrap
          ? { scrollWidth: wrap.scrollWidth, clientWidth: wrap.clientWidth }
          : null,
        gap: wrapperRect && buttonRect ? wrapperRect.right - buttonRect.right : null,
        tdPadRight: td ? getComputedStyle(td).paddingRight : "",
        sticky: sticky
          ? {
              left: sticky.getBoundingClientRect().left,
              right: sticky.getBoundingClientRect().right,
              clientWidth: sticky.clientWidth,
              scrollWidth: sticky.scrollWidth,
            }
          : null,
        tableWidth: table?.getBoundingClientRect().width || 0,
      };
    });
    check(
      "no horizontal page overflow at 375",
      narrow.docOverflow <= 1,
      String(narrow.docOverflow),
    );
    check(
      "Outcomes fits at 375 with a clear right gap",
      narrow.outcomesWidth > 0 &&
        narrow.outcomesWidth <= 360 &&
        narrow.outcomesScroll &&
        narrow.outcomesScroll.scrollWidth <= narrow.outcomesScroll.clientWidth + 1 &&
        narrow.gap !== null &&
        narrow.gap >= 6,
      `width ${narrow.outcomesWidth.toFixed(1)}, gap ${narrow.gap?.toFixed(1)}, pad ${narrow.tdPadRight}`,
    );
    // Reach the last Outcomes button with the keyboard so :focus-visible applies.
    let focused = false;
    for (let step = 0; step < 140 && !focused; step += 1) {
      await page.keyboard.press("Tab");
      focused = await page.evaluate(() => {
        const active = document.activeElement;
        if (!active || active.tagName !== "BUTTON") return false;
        const section = active.closest(".reports-outcomes");
        if (!section) return false;
        const rows = section.querySelectorAll("tbody tr");
        return (
          rows.length > 0 &&
          rows[rows.length - 1].querySelector("button") === active
        );
      });
    }
    const focusRing = await page.evaluate(() => {
      const active = document.activeElement;
      const buttonRect = active?.getBoundingClientRect();
      const wrap = active?.closest(".reports-outcomes");
      const wrapRect = wrap?.getBoundingClientRect();
      const style = active ? getComputedStyle(active) : null;
      return {
        label: active?.getAttribute("aria-label") || "",
        focusVisible: active?.matches(":focus-visible") || false,
        outlineStyle: style?.outlineStyle || "",
        outlineWidth: parseFloat(style?.outlineWidth || "0"),
        outlineOffset: parseFloat(style?.outlineOffset || "0"),
        buttonRight: buttonRect?.right || 0,
        wrapRight: wrapRect?.right || 0,
      };
    });
    check(
      "Outcomes focus ring is visible and not clipped at 375",
      focused &&
        focusRing.focusVisible &&
        focusRing.outlineStyle !== "none" &&
        focusRing.outlineWidth >= 2 &&
        focusRing.buttonRight + focusRing.outlineWidth + focusRing.outlineOffset <=
          focusRing.wrapRight + 0.5,
      `${focusRing.label}: outline ${focusRing.outlineWidth}px ${focusRing.outlineStyle}, right ${focusRing.buttonRight.toFixed(1)} (+${focusRing.outlineWidth + focusRing.outlineOffset}) / wrap ${focusRing.wrapRight.toFixed(1)}`,
    );
    const narrowList = await page.evaluate(() => {
      const sticky = document.querySelector(".reports-sticky");
      sticky.scrollLeft = 120;
      const firstCell = sticky.querySelector("tbody th");
      const table = sticky.querySelector("table");
      const before = firstCell.getBoundingClientRect().left;
      const stickyLeft = sticky.getBoundingClientRect().left;
      return {
        scrollLeft: sticky.scrollLeft,
        position: getComputedStyle(firstCell).position,
        cellOffset: before - stickyLeft,
        tableWidth: table.getBoundingClientRect().width,
      };
    });
    check(
      "first column stays put while the line table scrolls sideways",
      narrowList.scrollLeft > 50 &&
        narrowList.position === "sticky" &&
        Math.abs(narrowList.cellOffset) <= 1.5,
      `scrollLeft ${narrowList.scrollLeft}, position ${narrowList.position}, offset ${narrowList.cellOffset.toFixed(1)}`,
    );
    await page.evaluate(() => {
      location.hash =
        "#reports?period=7d&measure=answered&scope=line:q_intake";
    });
    await waitList(page, "answered", "line:q_intake");
    const narrowListWrap = await page.evaluate(() => {
      const wrap = document.querySelector(".reports-list .reports-table-wrap");
      wrap.scrollLeft = wrap.scrollWidth;
      const button = wrap.querySelector("tbody tr:first-child td:last-child button");
      const rect = button.getBoundingClientRect();
      const wrapRect = wrap.getBoundingClientRect();
      return {
        docOverflow: document.documentElement.scrollWidth - innerWidth,
        clientWidth: wrap.clientWidth,
        scrollWidth: wrap.scrollWidth,
        scrollLeft: wrap.scrollLeft,
        buttonRight: rect.right,
        buttonLeft: rect.left,
        wrapLeft: wrapRect.left,
        wrapRight: wrapRect.right,
      };
    });
    check(
      "list at 375 scrolls inside its wrapper and reaches Open call",
      narrowListWrap.docOverflow <= 1 &&
        narrowListWrap.scrollWidth > narrowListWrap.clientWidth + 1 &&
        narrowListWrap.buttonLeft >= narrowListWrap.wrapLeft - 0.5 &&
        narrowListWrap.buttonRight <= narrowListWrap.wrapRight + 0.5,
      `doc overflow ${narrowListWrap.docOverflow}, Open call ${narrowListWrap.buttonLeft.toFixed(1)}-${narrowListWrap.buttonRight.toFixed(1)} in ${narrowListWrap.wrapLeft.toFixed(1)}-${narrowListWrap.wrapRight.toFixed(1)}`,
    );
    await page.setViewportSize({ width: 1440, height: 1000 });
    await sleep(150);

    // ---------- Every number on the 30-day summary opens its matching list ----------
    await showSummary(page, "30d");
    const summaryData = await page.evaluate(
      async () => (await fetch("/api/reports?period=30d")).json(),
    );
    const buttons = await page.evaluate(() => {
      const out = [];
      document.querySelectorAll(".reports .section").forEach((section) => {
        const kind = section.querySelector("h2")?.textContent.trim();
        const table = section.querySelector("table");
        if (!table) return;
        const headers = [...table.querySelectorAll("thead th")].map((th) =>
          th.textContent.trim(),
        );
        table.querySelectorAll("tbody tr").forEach((row) => {
          const cells = [...row.children];
          const rowName = cells[0].textContent.trim();
          cells.forEach((cell, index) => {
            const button = cell.querySelector("button.rowlink");
            if (!button) return;
            out.push({
              label: button.getAttribute("aria-label"),
              text: button.textContent.trim(),
              kind,
              rowName,
              colLabel: headers[index],
              colIndex: index,
              isRowHeader: cell.tagName === "TH",
            });
          });
        });
      });
      return out;
    });
    const metas = [];
    for (const item of buttons) {
      let obj;
      let scope;
      let measure;
      if (item.kind === "By line") {
        if (item.isRowHeader) continue;
        measure = LINE_LABELS[item.colLabel];
        if (item.rowName === "All lines") {
          scope = "all";
          obj = summaryData.lineTotal;
        } else {
          const line = summaryData.lines.find((l) => l.name === item.rowName);
          if (!line) continue;
          scope = `line:${line.id}`;
          obj = line;
        }
      } else if (item.kind === "By person") {
        const person = summaryData.people.find((p) => p.name === item.rowName);
        if (!person) continue;
        scope = `person:${person.id}`;
        obj = person;
        if (item.colIndex === 0) {
          item.isNameButton = true;
          measure = "calls";
        } else {
          measure = PERSON_LABELS[item.colLabel];
        }
      } else if (item.kind === "Outcomes") {
        obj = summaryData.outcomes.find((o) => o.name === item.rowName);
        if (!obj) continue;
        scope = "all";
        measure = `outcome:${item.rowName}`;
      } else {
        continue;
      }
      if (!measure) continue;
      metas.push({
        ...item,
        measure,
        scope,
        obj,
        display: item.isNameButton
          ? obj.name
          : displayFor(item.kind, measure, obj),
      });
    }
    const positive = (value) =>
      typeof value === "number" && Number.isFinite(value) && value > 0;
    const lineButtons = (row) =>
      [
        row?.offered,
        row?.answered,
        row?.abandoned,
        row?.inGoalPct,
        row?.averageWait,
        row?.averageHandle,
      ].filter(positive).length;
    const expectedButtonCount =
      lineButtons(summaryData.lineTotal) +
      summaryData.lines.reduce((sum, line) => sum + lineButtons(line), 0) +
      summaryData.people.reduce(
        (sum, person) =>
          sum +
          (positive(person.calls) ? 2 : 0) +
          [person.averageHandle, person.averageWrap].filter(positive).length +
          (person.timeOnCallsPct != null ? 1 : 0),
        0,
      ) +
      summaryData.outcomes.filter((outcome) => positive(outcome.count)).length;
    check(
      "30-day summary has a button for every number",
      metas.length === expectedButtonCount &&
        new Set(metas.map((m) => m.kind)).size === 3,
      `${metas.length}/${expectedButtonCount} buttons: ` +
        `${metas.filter((m) => m.kind === "By line").length} line, ` +
        `${metas.filter((m) => m.kind === "By person").length} person, ` +
        `${metas.filter((m) => m.kind === "Outcomes").length} outcome`,
    );

    const loopFailures = [];
    let countChecks = 0;
    let valueChecks = 0;
    for (const info of metas) {
      const shownOk = info.text === info.display;
      const clicked = await clickSummaryLabel(page, info.label);
      if (!clicked) {
        loopFailures.push(`${info.label}: button not found`);
        continue;
      }
      try {
        await waitList(page, info.measure, info.scope);
      } catch {
        loopFailures.push(`${info.label}: list did not load`);
        await showSummary(page, "30d");
        continue;
      }
      const listState = await page.evaluate(async () => {
        const query = new URLSearchParams(location.hash.split("?")[1] || "");
        const params = new URLSearchParams({
          period: query.get("period") || "",
          measure: query.get("measure") || "",
          scope: query.get("scope") || "",
          page: query.get("page") || "1",
        });
        const response = await fetch("/api/reports/calls?" + params.toString());
        const data = await response.json();
        return {
          hashPeriod: query.get("period"),
          hashMeasure: query.get("measure"),
          hashScope: query.get("scope"),
          hashPage: query.get("page") || "1",
          status: response.status,
          data,
          count: document.querySelector(".reports-count strong")?.textContent || "",
          heading: document.querySelector(".reports-list-title")?.textContent || "",
          rows: document.querySelectorAll(".reports-list table tbody tr").length,
          alert: !!document.querySelector(".reports-list [role=alert]"),
          pager: document.querySelector(".reports-pager")?.innerText || "",
        };
      });
      const data = listState.data;
      const notes = [];
      if (!shownOk)
        notes.push(`summary text ${info.text} != ${info.display}`);
      if (
        listState.alert ||
        listState.status !== 200 ||
        listState.hashPeriod !== "30d" ||
        listState.hashMeasure !== info.measure ||
        listState.hashScope !== info.scope ||
        listState.hashPage !== "1"
      )
        notes.push(`route mismatch ${listState.hashPeriod}/${listState.hashMeasure}/${listState.hashScope}/${listState.hashPage}`);
      if (listState.rows !== (data.rows?.length || 0))
        notes.push(`rendered ${listState.rows} rows != api ${data.rows?.length}`);
      const expectedHeading = `${
        info.measure.startsWith("outcome:") ? info.rowName : MEASURE_LABELS[info.measure]
      }: ${data.scopeName || ""}`;
      if (listState.heading !== expectedHeading)
        notes.push(`heading "${listState.heading}" != "${expectedHeading}"`);
      const expected = expectedCount(data, info.scope);
      if (!expected || listState.count !== expected)
        notes.push(`count "${listState.count}" != "${expected}"`);
      if (!(data.totalRows > 0) || !(data.rows?.length > 0))
        notes.push("list is empty");
      if (AVERAGES.has(info.measure)) {
        valueChecks += 1;
        if (fmtDuration(data.value) !== info.text)
          notes.push(`average value ${fmtDuration(data.value)} != ${info.text}`);
      } else if (PERCENTS.has(info.measure)) {
        valueChecks += 1;
        if (fmtPercent(data.value) !== info.text)
          notes.push(`percent value ${fmtPercent(data.value)} != ${info.text}`);
      } else if (info.measure === "abandoned") {
        valueChecks += 1;
        if (
          data.value !== info.obj.abandoned ||
          data.totalRows !== info.obj.abandoned ||
          info.text !== fmtPercent(info.obj.abandonedPct)
        )
          notes.push(
            `abandoned raw ${data.value}/${data.totalRows} vs ${info.obj.abandoned}, shown ${info.text} vs ${fmtPercent(info.obj.abandonedPct)}`,
          );
      } else {
        countChecks += 1;
        if (info.isNameButton) {
          if (data.value !== info.obj.calls || data.value !== data.totalRows)
            notes.push(
              `person calls ${info.obj.calls} vs list value ${data.value} rows ${data.totalRows}`,
            );
        } else if (data.value !== data.totalRows || String(data.value) !== info.text) {
          notes.push(
            `count value ${data.value} rows ${data.totalRows} shown ${info.text}`,
          );
        }
      }
      if (notes.length) loopFailures.push(`${info.label}: ${notes.join("; ")}`);
      await backToSummary(page, "30d");
    }
    check(
      "every 30-day summary number opens its list with a matching count or value",
      loopFailures.length === 0,
      `${metas.length} buttons, ${countChecks} count checks, ${valueChecks} average/percent checks` +
        (loopFailures.length ? `; ${loopFailures.slice(0, 4).join(" | ")}` : ""),
    );

    // ---------- First, middle and last list pages ----------
    const answeredLabel = await page.evaluate(() => {
      const button = [...document.querySelectorAll(".reports button.rowlink")].find(
        (candidate) =>
          (candidate.getAttribute("aria-label") || "").startsWith(
            "Answered, All lines, ",
          ),
      );
      return button?.getAttribute("aria-label") || "";
    });
    check(
      "30-day summary has an Answered all-lines number",
      answeredLabel.length > 0,
      answeredLabel,
    );
    await page.getByRole("button", { name: answeredLabel, exact: true }).click();
    await waitList(page, "answered", "all", 1);
    const pagesInfo = await page.evaluate(async () => {
      const data = await (
        await fetch("/api/reports/calls?period=30d&measure=answered&scope=all&page=1")
      ).json();
      const pager = document.querySelector(".reports-pager");
      const buttons = [...pager.querySelectorAll("button")];
      return {
        pages: data.pages,
        rows: data.rows.length,
        totalRows: data.totalRows,
        scopeName: data.scopeName,
        pagerText: pager.innerText.replace(/\s+/g, " ").trim(),
        prevDisabled: buttons.find((b) => b.textContent.trim() === "Previous")?.disabled,
        nextDisabled: buttons.find((b) => b.textContent.trim() === "Next")?.disabled,
        heading: document.querySelector(".reports-list-title")?.textContent,
        count: document.querySelector(".reports-count strong")?.textContent,
      };
    });
    check(
      "list page 1 shows Previous disabled and Next enabled",
      pagesInfo.pages >= 3 &&
        pagesInfo.rows === 50 &&
        /Page 1 of /.test(pagesInfo.pagerText) &&
        pagesInfo.prevDisabled === true &&
        pagesInfo.nextDisabled === false &&
        pagesInfo.heading === `Answered: ${pagesInfo.scopeName}` &&
        pagesInfo.count === `${pagesInfo.totalRows} calls`,
      `${pagesInfo.pagerText}, ${pagesInfo.rows} rows, "${pagesInfo.heading}", "${pagesInfo.count}", pages ${pagesInfo.pages}, prev ${pagesInfo.prevDisabled}, next ${pagesInfo.nextDisabled}`,
    );
    await page.getByRole("button", { name: "Next", exact: true }).click();
    await waitList(page, "answered", "all", 2);
    const page2 = await page.evaluate(async () => {
      const data = await (
        await fetch("/api/reports/calls?period=30d&measure=answered&scope=all&page=2")
      ).json();
      const text = document.querySelector(".reports-list tbody tr")?.innerText || "";
      return {
        pager: document.querySelector(".reports-pager")?.innerText.replace(/\s+/g, " ").trim(),
        rows: document.querySelectorAll(".reports-list tbody tr").length,
        firstRow: text,
        expected: data.rows[0],
      };
    });
    check(
      "Next moves to list page 2",
      /Page 2 of /.test(page2.pager) &&
        page2.rows === 50 &&
        page2.firstRow.includes(page2.expected.callerName) &&
        page2.firstRow.includes(page2.expected.lineName),
      `${page2.pager}, first row ${page2.expected.callerName}`,
    );
    await page.getByRole("button", { name: "Previous", exact: true }).click();
    await waitList(page, "answered", "all", 1);
    check(
      "Previous returns to list page 1",
      /Page 1 of /.test(
        await page.locator(".reports-pager").innerText(),
      ),
      "Page 1",
    );
    const middlePage = Math.max(2, Math.floor(pagesInfo.pages / 2));
    await page.evaluate((pageNo) => {
      location.hash = `#reports?period=30d&measure=answered&scope=all&page=${pageNo}`;
    }, middlePage);
    await waitList(page, "answered", "all", middlePage);
    const middle = await page.evaluate(async (pageNo) => {
      const data = await (
        await fetch(
          `/api/reports/calls?period=30d&measure=answered&scope=all&page=${pageNo}`,
        )
      ).json();
      const pager = document.querySelector(".reports-pager");
      const buttons = [...pager.querySelectorAll("button")];
      const firstRow = document.querySelector(".reports-list tbody tr")?.innerText || "";
      return {
        text: pager.innerText.replace(/\s+/g, " ").trim(),
        prevDisabled: buttons.find((b) => b.textContent.trim() === "Previous")?.disabled,
        nextDisabled: buttons.find((b) => b.textContent.trim() === "Next")?.disabled,
        rows: document.querySelectorAll(".reports-list tbody tr").length,
        matches: firstRow.includes(data.rows[0].callerName),
      };
    }, middlePage);
    check(
      "middle list page loads with both pager directions enabled",
      middle.text.includes(`Page ${middlePage} of ${pagesInfo.pages}`) &&
        middle.prevDisabled === false &&
        middle.nextDisabled === false &&
        middle.rows === 50 &&
        middle.matches,
      `${middle.text}, ${middle.rows} rows`,
    );
    await page.getByRole("button", { name: "Next", exact: true }).click();
    await waitList(page, "answered", "all", middlePage + 1);
    check(
      "paging forward from the middle page works",
      (await page.locator(".reports-pager").innerText()).includes(
        `Page ${middlePage + 1} of ${pagesInfo.pages}`,
      ),
      `Page ${middlePage + 1}`,
    );
    await page.getByRole("button", { name: "Previous", exact: true }).click();
    await waitList(page, "answered", "all", middlePage);
    await page.evaluate((pageNo) => {
      location.hash = `#reports?period=30d&measure=answered&scope=all&page=${pageNo}`;
    }, pagesInfo.pages);
    await waitList(page, "answered", "all", pagesInfo.pages);
    const last = await page.evaluate(async (pageNo) => {
      const data = await (
        await fetch(
          `/api/reports/calls?period=30d&measure=answered&scope=all&page=${pageNo}`,
        )
      ).json();
      const pager = document.querySelector(".reports-pager");
      const buttons = [...pager.querySelectorAll("button")];
      const firstRow = document.querySelector(".reports-list tbody tr")?.innerText || "";
      return {
        text: pager.innerText.replace(/\s+/g, " ").trim(),
        prevDisabled: buttons.find((b) => b.textContent.trim() === "Previous")?.disabled,
        nextDisabled: buttons.find((b) => b.textContent.trim() === "Next")?.disabled,
        rows: document.querySelectorAll(".reports-list tbody tr").length,
        apiRows: data.rows.length,
        matches: firstRow.includes(data.rows[0].callerName),
      };
    }, pagesInfo.pages);
    check(
      "last list page shows Next disabled and the remaining rows",
      last.text.includes(`Page ${pagesInfo.pages} of ${pagesInfo.pages}`) &&
        last.prevDisabled === false &&
        last.nextDisabled === true &&
        last.rows === last.apiRows &&
        last.rows > 0 &&
        last.rows <= 50 &&
        last.matches,
      `${last.text}, ${last.rows} rows`,
    );
    // A short two-page list reaches its last page with Next and stops there.
    await page.evaluate(() => {
      location.hash =
        "#reports?period=30d&measure=abandoned&scope=line:q_intake";
    });
    await waitList(page, "abandoned", "line:q_intake", 1);
    const shortPages = await page.evaluate(async () => {
      const data = await (
        await fetch(
          "/api/reports/calls?period=30d&measure=abandoned&scope=line:q_intake&page=1",
        )
      ).json();
      return { pages: data.pages, totalRows: data.totalRows };
    });
    await page.getByRole("button", { name: "Next", exact: true }).click();
    await waitList(page, "abandoned", "line:q_intake", 2);
    const shortLast = await page.evaluate(() => {
      const pager = document.querySelector(".reports-pager");
      const buttons = [...pager.querySelectorAll("button")];
      return {
        text: pager.innerText.replace(/\s+/g, " ").trim(),
        nextDisabled: buttons.find((b) => b.textContent.trim() === "Next")?.disabled,
        prevDisabled: buttons.find((b) => b.textContent.trim() === "Previous")?.disabled,
        rows: document.querySelectorAll(".reports-list tbody tr").length,
      };
    });
    check(
      "Next reaches the last page of the abandoned list and disables Next",
      shortPages.pages === 2 &&
        shortLast.text.includes("Page 2 of 2") &&
        shortLast.nextDisabled === true &&
        shortLast.prevDisabled === false &&
        shortLast.rows === shortPages.totalRows - 50,
      `${shortLast.text}, ${shortLast.rows}/${shortPages.totalRows - 50} rows`,
    );

    // ---------- Back twice restores both scroll positions ----------
    await showSummary(page, "30d");
    await page.evaluate(() => {
      window.__noReload = "alive";
    });
    const summarySaved = await page.evaluate(() => {
      const main = document.querySelector(".cc main");
      const canWin = document.documentElement.scrollHeight > innerHeight + 20;
      const canMain = main.scrollHeight > main.clientHeight + 20;
      let win = 0;
      let mainTop = 0;
      if (canWin) {
        win = Math.min(
          520,
          document.documentElement.scrollHeight - innerHeight - 5,
        );
        window.scrollTo(0, win);
      }
      if (canMain) {
        mainTop = Math.min(360, main.scrollHeight - main.clientHeight - 5);
        main.scrollTop = mainTop;
      }
      const outcomeButton = [
        ...document.querySelectorAll(".reports-outcomes button.rowlink"),
      ].pop();
      return {
        canWin,
        canMain,
        win: window.scrollY,
        main: main.scrollTop,
        label: outcomeButton?.getAttribute("aria-label") || "",
      };
    });
    await clickSummaryLabel(page, summarySaved.label);
    await waitListReady(page);
    const openedOutcome = await page.evaluate(() => {
      const query = new URLSearchParams(location.hash.split("?")[1] || "");
      return {
        measure: query.get("measure"),
        scope: query.get("scope"),
        reset: {
          win: window.scrollY,
          main: document.querySelector(".cc main").scrollTop,
        },
      };
    });
    const listSaved = await page.evaluate(() => {
      const main = document.querySelector(".cc main");
      const canWin = document.documentElement.scrollHeight > innerHeight + 20;
      const canMain = main.scrollHeight > main.clientHeight + 20;
      let win = 0;
      let mainTop = 0;
      if (canWin) {
        win = Math.min(
          520,
          document.documentElement.scrollHeight - innerHeight - 5,
        );
        window.scrollTo(0, win);
      }
      if (canMain) {
        mainTop = Math.min(360, main.scrollHeight - main.clientHeight - 5);
        main.scrollTop = mainTop;
      }
      return {
        canWin,
        canMain,
        win: window.scrollY,
        main: main.scrollTop,
        hash: location.hash,
        pager: document.querySelector(".reports-pager")?.innerText.replace(/\s+/g, " ").trim(),
      };
    });
    const callButton = page.locator(".reports-list tbody tr button.text").nth(10);
    await callButton.click();
    await page.waitForFunction(
      () => {
        if (!location.hash.startsWith("#history?call=")) return false;
        const record = document.querySelector("details.record[open]");
        const facts = record?.querySelector(".facts")?.innerText || "";
        return facts.includes("Reference");
      },
      null,
      { timeout: 15000 },
    );
    await page
      .getByRole("button", { name: "Back to reports", exact: true })
      .click();
    await waitListReady(page);
    const firstBack = await page
      .waitForFunction(
        (saved) => {
          const main = document.querySelector(".cc main");
          const winOk = !saved.canWin || Math.abs(window.scrollY - saved.win) <= 2;
          const mainOk =
            !saved.canMain || Math.abs(main.scrollTop - saved.main) <= 2;
          return winOk && mainOk;
        },
        listSaved,
        { timeout: 5000 },
      )
      .then(() => true)
      .catch(() => false);
    await sleep(100);
    const backList = await page.evaluate((saved) => {
      const main = document.querySelector(".cc main");
      return {
        win: window.scrollY,
        main: main.scrollTop,
        hash: location.hash,
        pager: document.querySelector(".reports-pager")?.innerText.replace(/\s+/g, " ").trim(),
        marker: window.__noReload,
      };
    }, listSaved);
    check(
      "Back from a call returns to the list with the same scroll place",
      firstBack &&
        backList.hash === listSaved.hash &&
        backList.pager === listSaved.pager &&
        (!listSaved.canWin || Math.abs(backList.win - listSaved.win) <= 2) &&
        (!listSaved.canMain || Math.abs(backList.main - listSaved.main) <= 2) &&
        backList.marker === "alive",
      `win ${backList.win}/${listSaved.win}, main ${backList.main}/${listSaved.main}, ${backList.pager}`,
    );
    await page
      .getByRole("button", { name: "Back to reports", exact: true })
      .click();
    await waitSummary(page, "30d");
    const secondBack = await page
      .waitForFunction(
        (saved) => {
          const main = document.querySelector(".cc main");
          const winOk = !saved.canWin || Math.abs(window.scrollY - saved.win) <= 2;
          const mainOk =
            !saved.canMain || Math.abs(main.scrollTop - saved.main) <= 2;
          return winOk && mainOk;
        },
        summarySaved,
        { timeout: 5000 },
      )
      .then(() => true)
      .catch(() => false);
    await sleep(120);
    const backSummary = await page.evaluate((saved) => {
      const main = document.querySelector(".cc main");
      return {
        win: window.scrollY,
        main: main.scrollTop,
        active: document.activeElement?.getAttribute("aria-label") || "",
        marker: window.__noReload,
        saved: saved.label,
      };
    }, summarySaved);
    const secondOk =
      secondBack &&
      (summarySaved.canWin || summarySaved.canMain) &&
      (!summarySaved.canWin ||
        Math.abs(backSummary.win - summarySaved.win) <= 2) &&
      (!summarySaved.canMain ||
        Math.abs(backSummary.main - summarySaved.main) <= 2) &&
      openedOutcome.measure?.startsWith("outcome:");
    check(
      "second Back returns to the summary at the same scroll place",
      secondOk,
      `waited ${secondBack}, canWin ${summarySaved.canWin}, canMain ${summarySaved.canMain}, win ${backSummary.win}/${summarySaved.win}, main ${backSummary.main}/${summarySaved.main}, measure ${openedOutcome.measure}`,
    );
    // A direct summary -> list -> Back returns focus to the number pressed.
    const focusSaved = await page.evaluate(() => {
      const main = document.querySelector(".cc main");
      if (document.documentElement.scrollHeight > innerHeight + 20) {
        window.scrollTo(
          0,
          Math.min(320, document.documentElement.scrollHeight - innerHeight - 5),
        );
      }
      if (main.scrollHeight > main.clientHeight + 20) {
        main.scrollTop = Math.min(220, main.scrollHeight - main.clientHeight - 5);
      }
      const button = [
        ...document.querySelectorAll(".reports-outcomes button.rowlink"),
      ].pop();
      return { label: button?.getAttribute("aria-label") || "" };
    });
    await clickSummaryLabel(page, focusSaved.label);
    await waitListReady(page);
    await page
      .getByRole("button", { name: "Back to reports", exact: true })
      .click();
    await waitSummary(page, "30d");
    await page
      .waitForFunction(
        (label) => document.activeElement?.getAttribute("aria-label") === label,
        focusSaved.label,
        { timeout: 5000 },
      )
      .catch(() => {});
    const focusBack = await page.evaluate(() => ({
      active: document.activeElement?.getAttribute("aria-label") || "",
    }));
    check(
      "direct Back from a list returns focus to the number pressed",
      focusBack.active === focusSaved.label,
      `focus "${focusBack.active}" wanted "${focusSaved.label}"`,
    );

    // ---------- Open a call older than the newest 100 ----------
    await showSummary(page, "30d");
    await page.evaluate(() => {
      location.hash = "#reports?period=30d&measure=answered&scope=all&page=50";
    });
    await waitList(page, "answered", "all", 50);
    const old = await page.evaluate(async () => {
      const list = await (
        await fetch("/api/reports/calls?period=30d&measure=answered&scope=all&page=50")
      ).json();
      const newest = await (await fetch("/api/calls/finished")).json();
      const pick = list.rows[0];
      return {
        callId: pick.callId,
        at: pick.at,
        newestCount: newest.calls?.length || 0,
        inNewest:
          (newest.calls || []).some((call) => call.id === pick.callId),
      };
    });
    const mark = maya.requests.length;
    await page.locator(".reports-list tbody tr button.text").first().click();
    await page.waitForFunction(
      (id) => {
        if (!location.hash.includes(id)) return false;
        const record = document.querySelector("details.record[open]");
        const facts = record?.querySelector(".facts")?.innerText || "";
        return facts.includes("Reference") && facts.includes(id);
      },
      old.callId,
      { timeout: 15000 },
    );
    await sleep(150);
    const oldDetail = await page.evaluate((id) => {
      const records = [...document.querySelectorAll("details.record")];
      const record = document.querySelector("details.record[open]");
      const facts = record?.querySelector(".facts")?.innerText || "";
      const labels = [...(record?.querySelectorAll(".facts dt") || [])].map((el) =>
        el.textContent.trim(),
      );
      const values = [...(record?.querySelectorAll(".facts dd") || [])].map((el) =>
        el.textContent.trim(),
      );
      return {
        recordCount: records.length,
        openCount: records.filter((item) => item.hasAttribute("open")).length,
        callId: values[labels.indexOf("Reference")] || "",
        facts,
        hasBack: [...document.querySelectorAll("main button")].some(
          (button) => button.textContent.trim() === "Back to reports",
        ),
      };
    }, old.callId);
    const oldRequests = rowsMatching(
      maya.requests.slice(mark),
      "GET",
      "/api/calls/" + old.callId,
    );
    check(
      "Open call for a call older than the newest 100 loads its detail",
      !old.inNewest &&
        oldRequests.length === 1 &&
        oldDetail.recordCount === 1 &&
        oldDetail.openCount === 1 &&
        oldDetail.callId === old.callId &&
        oldDetail.hasBack &&
        oldDetail.facts.includes("Direction") &&
        oldDetail.facts.includes("Timeline"),
      `id ${old.callId} (${old.at}), newest ${old.newestCount}, GET ${oldRequests.length}, records ${oldDetail.recordCount}`,
    );
    await page
      .getByRole("button", { name: "Back to reports", exact: true })
      .click();
    await waitList(page, "answered", "all", 50);
    await showSummary(page, "30d");

    // ---------- Two quick period presses ----------
    await showSummary(page, "7d");
    net.delay30d = true;
    net.delayed30d = 0;
    await page.selectOption('select[aria-label="Period"]', "30d");
    await page.waitForTimeout(60);
    await page.selectOption('select[aria-label="Period"]', "today");
    await waitSummary(page, "today");
    const todayShowsLatest = (state) =>
      state.offered > 0
        ? state.label === `Offered, All lines, ${state.offered}`
        : state.label === "" &&
          state.empty &&
          state.buttons === 0;
    const todayFirst = await page.evaluate(async () => {
      const data = await (await fetch("/api/reports?period=today")).json();
      const root = document.querySelector(".reports");
      const button = [...document.querySelectorAll(".reports button.rowlink")].find(
        (candidate) =>
          (candidate.getAttribute("aria-label") || "").startsWith(
            "Offered, All lines, ",
          ),
      );
      return {
        hash: location.hash,
        select: document.querySelector('select[aria-label="Period"]').value,
        label: button?.getAttribute("aria-label") || "",
        offered: data.lineTotal?.offered ?? 0,
        empty: (root?.innerText || "").includes("No calls in this period."),
        buttons: document.querySelectorAll(".reports button.rowlink").length,
        asOf: (document.querySelector(".reports-toolbar")?.innerText || "").includes(
          "Finished calls",
        ),
      };
    });
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && (net.delayed30d || 0) < 1) await sleep(100);
    await sleep(250);
    const todayAfter = await page.evaluate(async () => {
      const data = await (await fetch("/api/reports?period=today")).json();
      const root = document.querySelector(".reports");
      const button = [...document.querySelectorAll(".reports button.rowlink")].find(
        (candidate) =>
          (candidate.getAttribute("aria-label") || "").startsWith(
            "Offered, All lines, ",
          ),
      );
      return {
        hash: location.hash,
        select: document.querySelector('select[aria-label="Period"]').value,
        label: button?.getAttribute("aria-label") || "",
        offered: data.lineTotal?.offered ?? 0,
        empty: (root?.innerText || "").includes("No calls in this period."),
        buttons: document.querySelectorAll(".reports button.rowlink").length,
      };
    });
    check(
      "two quick period presses leave the latest period showing",
      net.delayed30d >= 1 &&
        todayFirst.hash === "#reports?period=today" &&
        todayFirst.select === "today" &&
        todayShowsLatest(todayFirst) &&
        todayFirst.asOf &&
        todayAfter.hash === "#reports?period=today" &&
        todayAfter.select === "today" &&
        todayShowsLatest(todayAfter) &&
        todayFirst.offered !== summaryData.lineTotal.offered,
      `30d request delayed and completed (${net.delayed30d}); showing ${todayAfter.label || (todayAfter.empty ? "empty today" : "none")} (30d was ${summaryData.lineTotal.offered})`,
    );
    net.delay30d = false;

    // ---------- Incoming call while a list is open ----------
    await page.evaluate(() => {
      location.hash =
        "#reports?period=7d&measure=answered&scope=line:q_intake";
    });
    await waitList(page, "answered", "line:q_intake", 1);
    const listBeforeRing = await page.evaluate(() => {
      window.__noReload = "alive";
      return {
        hash: location.hash,
        heading: document.querySelector(".reports-list-title")?.textContent || "",
        rows: document.querySelectorAll(".reports-list tbody tr").length,
      };
    });
    const beforeIds = (await queuedCalls(context)).map((call) => call.id);
    await page
      .getByRole("button", { name: "Start practice call", exact: true })
      .click();
    const offer = await waitForNewOffer(context, beforeIds);
    const picker = page.locator('select[aria-label="Agent"]');
    if ((await picker.count()) && offer.offered_agent_id) {
      const current = await picker.inputValue().catch(() => "");
      if (current !== offer.offered_agent_id) {
        await picker.selectOption(offer.offered_agent_id).catch(() => {});
      }
    }
    await page.getByRole("button", { name: "Answer", exact: true }).waitFor();
    await page.waitForFunction(
      () => document.title.includes("Incoming call"),
      null,
      { timeout: 5000 },
    );
    await page.waitForFunction(
      () => {
        const audio = document.querySelector("audio");
        return audio && !audio.paused && audio.loop;
      },
      null,
      { timeout: 5000 },
    );
    const ringing = await page.evaluate(() => {
      const audio = document.querySelector("audio");
      return {
        banner: !!document.querySelector(".callbar.ringing"),
        hash: location.hash,
        listVisible: !!document.querySelector(".reports-list"),
        heading: document.querySelector(".reports-list-title")?.textContent || "",
        rows: document.querySelectorAll(".reports-list tbody tr").length,
        marker: window.__noReload,
        title: document.title,
        playing: audio ? !audio.paused && audio.loop : false,
      };
    });
    check(
      "incoming call rings while a report list stays open",
      ringing.banner &&
        ringing.playing &&
        ringing.title.includes("Incoming call") &&
        ringing.listVisible &&
        ringing.rows === listBeforeRing.rows &&
        ringing.heading === listBeforeRing.heading &&
        ringing.hash === listBeforeRing.hash &&
        ringing.marker === "alive" &&
        offer.offered_agent_id === SUPERVISOR.staffId,
      `offer ${offer.id}, offered ${offer.offered_agent_id}, list ${ringing.rows} rows, playing ${ringing.playing}`,
    );
    await page.getByRole("button", { name: "Answer", exact: true }).click();
    await page.getByRole("button", { name: "Mute", exact: true }).waitFor();
    await page.waitForFunction(
      () => {
        const audio = document.querySelector("audio");
        return audio && audio.paused;
      },
      null,
      { timeout: 5000 },
    );
    let answeredState = null;
    const stateDeadline = Date.now() + 5000;
    while (Date.now() < stateDeadline) {
      answeredState = await readState(context);
      const call = (answeredState.snapshot?.calls ?? []).find(
        (item) => item.id === offer.id,
      );
      if (call && call.state === "bridged") break;
      await sleep(100);
    }
    const answeredCall = (answeredState?.snapshot?.calls ?? []).find(
      (item) => item.id === offer.id,
    );
    const answered = await page.evaluate(() => ({
      marker: window.__noReload,
      list: !!document.querySelector(".reports-list"),
      hash: location.hash,
      title: document.title,
      playing: (() => {
        const audio = document.querySelector("audio");
        return audio ? !audio.paused : null;
      })(),
      hasHangUp: [...document.querySelectorAll("button")].some(
        (button) => button.textContent.trim() === "Hang up",
      ),
    }));
    check(
      "Answer connects without reloading the page",
      answered.marker === "alive" &&
        !answered.list &&
        answered.hasHangUp &&
        answered.title.includes("Incoming call") === false &&
        answered.playing === false &&
        answeredCall?.state === "bridged" &&
        answeredCall?.agent_id === SUPERVISOR.staffId,
      `state ${answeredCall?.state}, hash ${answered.hash}, marker ${answered.marker}`,
    );
    await page.getByRole("button", { name: "Hang up", exact: true }).click();
    await finishWrap(page);
    await cleanLeftoverQueued(context);
    const afterWrap = await readState(context);
    check(
      "test call is disposed after wrap-up",
      !(afterWrap.snapshot?.calls ?? []).some((call) =>
        ["queued", "agent_ringing", "agent_answered", "bridged", "held"].includes(
          call.state,
        ),
      ),
      "no live calls left",
    );

    check(
      "no console errors or failed requests in the supervisor session",
      maya.errors.length === 0 && maya.bad.length === 0,
      `console ${maya.errors.length}${maya.errors[0] ? " (" + maya.errors[0].slice(0, 140) + ")" : ""}, failed ${maya.bad.length}${maya.bad[0] ? " (" + maya.bad[0].slice(0, 140) + ")" : ""}`,
    );

    // ---------- Agent role: no Reports, API 403 ----------
    agentPage = await newPage(browser);
    await signIn(agentPage.page, AGENT);
    const agentNav = await agentPage.page.evaluate(() => ({
      links: [...document.querySelectorAll('nav[aria-label="Pages"] a')].map(
        (link) => ({ text: link.textContent.trim(), href: link.getAttribute("href") }),
      ),
    }));
    check(
      "agent navigation has no Reports link",
      agentNav.links.length > 0 &&
        agentNav.links.every((link) => link.text !== "Reports") &&
        agentNav.links.every((link) => !String(link.href || "").includes("reports")),
      agentNav.links.map((link) => link.text).join(", "),
    );
    const agentStatuses = {};
    for (const path of [
      "/api/reports?period=7d",
      "/api/reports/calls?period=7d&measure=answered&scope=all&page=1",
      "/api/reports/export?period=7d",
    ]) {
      const response = await agentPage.context.request.get(origin + path);
      const body = await response.json().catch(() => ({}));
      agentStatuses[path] = `${response.status()} ${body.code || ""}`.trim();
      check(
        `agent gets 403 for ${path.split("?")[0]}`,
        response.status() === 403 && body.code === "FORBIDDEN",
        agentStatuses[path],
      );
    }
    await agentPage.page.evaluate(() => {
      location.hash = "#reports?period=7d";
    });
    await sleep(500);
    const agentDirect = await agentPage.page.evaluate(() => ({
      reports: !!document.querySelector(".reports, .reports-list"),
      current: document.querySelector('nav a[aria-current="page"]')?.textContent.trim() || "",
      title: document.title,
    }));
    check(
      "agent typing the reports hash stays out of Reports",
      !agentDirect.reports && agentDirect.current === "My work",
      `reports ${agentDirect.reports}, current "${agentDirect.current}"`,
    );
    check(
      "no console errors or failed requests in the agent session",
      agentPage.errors.length === 0 && agentPage.bad.length === 0,
      `console ${agentPage.errors.length}${agentPage.errors[0] ? " (" + agentPage.errors[0].slice(0, 140) + ")" : ""}, failed ${agentPage.bad.length}${agentPage.bad[0] ? " (" + agentPage.bad[0].slice(0, 140) + ")" : ""}`,
    );
  } finally {
    await browser.close();
  }
  const failed = results.filter((item) => !item.ok);
  if (failed.length) {
    console.error(`${failed.length} of ${results.length} checks failed`);
    process.exitCode = 1;
  } else {
    console.log(`passed ${results.length} reports browser checks`);
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
