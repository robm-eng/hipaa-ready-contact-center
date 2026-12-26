"use strict";
// Status-change probe: measures availability changes with 1, then 2, then 4
// signed-in staff pages, and the same 4 at once by plain HTTP from Node with
// the signed-in cookies. Places NO calls and needs no Telnyx key or live gate.
// Refuses to run if any call is open on the desk; always puts all four staff
// back to Available. Never prints cookies or passwords.
//
// Usage:
//   node tools/softphone-tests/tests/probe-status.cjs --app-url=https://...
//   (SOFTPHONE_APP_URL works too; password from SOFTPHONE_OPERATOR_PASSWORD or
//    the harness password file at config.OPERATOR_PASSWORD_FILE.)
// Options: --rounds=5  --evidence-dir=/path
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const https = require("node:https");
const config = require("../config.cjs");
const liveOps = require("../live/live-ops.cjs");
const { launchStaff } = require("../staff-browser.cjs");
const timesHelpers = require("./t-times.cjs");

const args = config.parseArgs();
const appUrl = String(args["app-url"] || process.env.SOFTPHONE_APP_URL || "").replace(/\/$/, "");
const evidenceDir = String(args["evidence-dir"] || config.LIVE_EVIDENCE_DIR);
const ROUNDS = Math.max(1, Math.min(10, Number(args.rounds || 5)));
const STAFF_KEYS = ["maya", "luis", "priya", "owen"];
const GROUPS = [["maya"], ["maya", "luis"], ["maya", "luis", "priya", "owen"]];
const LOCAL = process.env.SOFTPHONE_LOCAL === "1" || Boolean(process.env.SOFTPHONE_FAKE_TELNYX_URL);
const sleep = config.sleep;

if (!appUrl) {
  console.log("usage: node tools/softphone-tests/tests/probe-status.cjs --app-url=https://... [--rounds=5] [--evidence-dir=path]");
  process.exit(2);
}

// Raw HTTP with start / first byte / end timing and env-visible headers.
const keepAliveAgent = (url) => new (url.protocol === "https:" ? https : http).Agent({ keepAlive: true, maxSockets: 16 });
const appAgent = keepAliveAgent(new URL(appUrl));

function rawRequest(urlString, { method = "GET", headers = {}, body = null, timeoutMs = 45000 } = {}) {
  return new Promise((resolve) => {
    const u = new URL(urlString);
    const lib = u.protocol === "https:" ? https : http;
    const started = Date.now();
    const row = {
      start: started,
      firstByte: null,
      end: null,
      status: null,
      envoy: null,
      contentLength: null,
      bytes: null,
      error: null,
    };
    let settled = false;
    const done = (json, text) => {
      if (settled) return;
      settled = true;
      resolve({ row, json, text });
    };
    const req = lib.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || (u.protocol === "https:" ? 443 : 80),
        path: u.pathname + u.search,
        method,
        headers: {
          accept: "application/json",
          ...(body ? { "content-type": "application/json", "content-length": Buffer.byteLength(body) } : {}),
          ...headers,
        },
        agent: appAgent,
        timeout: timeoutMs,
      },
      (res) => {
        row.firstByte = Date.now();
        row.status = res.statusCode;
        row.envoy = res.headers["x-envoy-upstream-service-time"] ?? null;
        row.contentLength = res.headers["content-length"] ?? null;
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          row.end = Date.now();
          const buf = Buffer.concat(chunks);
          row.bytes = buf.length;
          const text = buf.toString("utf8");
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {}
          done(json, text);
        });
        res.on("error", (e) => {
          row.end = Date.now();
          row.error = String((e && e.message) || e).slice(0, 80);
          done(null, "");
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", (e) => {
      row.end = Date.now();
      if (row.status == null) row.status = "failed";
      row.error = String((e && e.message) || e).slice(0, 80);
      done(null, "");
    });
    if (body) req.write(body);
    req.end();
  });
}

function cookieHeaderFrom(cookies) {
  const host = new URL(appUrl).hostname;
  return (cookies || [])
    .filter((c) => {
      const d = String(c.domain || "").replace(/^\./, "");
      return c.name && (host === d || host.endsWith("." + d));
    })
    .map((c) => `${c.name}=${c.value}`)
    .join("; ");
}

async function readState(cookie) {
  const res = await rawRequest(appUrl + "/api/state", { headers: cookie ? { cookie } : {} });
  if (res.row.status !== 200 || !res.json) throw new Error(`could not read /api/state (status ${res.row.status || res.row.error || "?"})`);
  return res.json;
}

function agentsOf(state) {
  return state?.snapshot?.agents || [];
}

// Any call on the desk at all (live state carries ringing, waiting, active,
// held and wrap-up calls; finished calls are not in it).
function openCallsOf(state) {
  return state?.snapshot?.calls || [];
}

async function refuseIfOpenCalls(cookie, when) {
  const state = await readState(cookie);
  const calls = openCallsOf(state);
  if (calls.length) {
    const states = [...new Set(calls.map((c) => c.state || "?"))].slice(0, 6).join(", ");
    console.log(`REFUSED: ${calls.length} call(s) are open on the desk (${states}) ${when}. No status changes made.`);
    process.exitCode = 2;
    return false;
  }
  return true;
}

async function postStatus(cookie, key, status) {
  return rawRequest(appUrl + "/api/agent", {
    method: "POST",
    headers: { cookie },
    body: JSON.stringify({ agentId: config.STAFF[key].agentId, status }),
  });
}

async function waitAllAvailable(cookie, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const state = await readState(cookie).catch(() => null);
    const agents = state ? agentsOf(state) : [];
    if (
      agents.length &&
      STAFF_KEYS.every((k) => agents.find((a) => a.id === config.STAFF[k].agentId)?.status === "Available")
    )
      return true;
    if (Date.now() >= deadline) return false;
    await sleep(150);
  }
}

// In-page recorder: every fetch/XHR/EventSource start, first byte, end,
// status, x-envoy-upstream-service-time and size. No cookies or headers kept.
function installProbe() {
  if (window.__probe) return;
  const rows = [];
  window.__probe = rows;
  const enc = new TextEncoder();
  const cleanPath = (raw) => {
    try {
      const u = new URL(raw, location.href);
      return u.pathname + u.search;
    } catch {
      return String(raw).slice(0, 120);
    }
  };
  const header = (headers, name) => {
    try {
      return headers && typeof headers.get === "function" ? headers.get(name) : null;
    } catch {
      return null;
    }
  };
  const baseRow = (via, method, raw) => ({
    via,
    method,
    path: cleanPath(raw),
    start: Date.now(),
    firstByte: null,
    end: null,
    status: null,
    envoy: null,
    contentLength: null,
    bytes: null,
    error: null,
  });
  const origFetch = window.fetch.bind(window);
  window.fetch = async (...args) => {
    const raw = typeof args[0] === "string" ? args[0] : (args[0] && args[0].url) || "";
    const init = args[1] || {};
    const method = String(init.method || (args[0] && args[0].method) || "GET").toUpperCase();
    const row = baseRow("fetch", method, raw);
    rows.push(row);
    try {
      const res = await origFetch(...args);
      row.firstByte = Date.now();
      row.status = res.status;
      row.envoy = header(res.headers, "x-envoy-upstream-service-time");
      row.contentLength = header(res.headers, "content-length");
      try {
        const text = await res.clone().text();
        row.bytes = enc.encode(text).length;
      } catch {}
      row.end = Date.now();
      return res;
    } catch (e) {
      row.end = Date.now();
      row.status = "failed";
      row.error = String((e && e.message) || e).slice(0, 80);
      throw e;
    }
  };
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__probeRow = { via: "xhr", method: String(method || "GET").toUpperCase(), path: cleanPath(url) };
    return origOpen.call(this, method, url, ...rest);
  };
  XMLHttpRequest.prototype.send = function (...sendArgs) {
    const base = this.__probeRow;
    if (base) {
      const row = { ...base, start: Date.now(), firstByte: null, end: null, status: null, envoy: null, contentLength: null, bytes: null, error: null };
      rows.push(row);
      this.addEventListener("readystatechange", () => {
        if (this.readyState === 2 && row.firstByte == null) row.firstByte = Date.now();
      });
      this.addEventListener("loadend", () => {
        row.end = Date.now();
        try {
          row.status = this.status;
          row.envoy = this.getResponseHeader("x-envoy-upstream-service-time");
          row.contentLength = this.getResponseHeader("content-length");
          row.bytes = enc.encode(this.responseText || "").length;
        } catch {}
      });
    }
    return origSend.apply(this, sendArgs);
  };
  const OrigES = window.EventSource;
  if (OrigES) {
    const ProbeES = function (url, options) {
      const row = baseRow("sse", "GET", url);
      rows.push(row);
      const es = new OrigES(url, options);
      es.addEventListener("open", () => {
        row.firstByte = Date.now();
        row.status = 200;
      });
      es.addEventListener("error", () => {
        row.error = "sse-error";
      });
      return es;
    };
    ProbeES.prototype = OrigES.prototype;
    Object.assign(ProbeES, OrigES);
    window.EventSource = ProbeES;
  }
}

const rel = (n, base) => (n == null ? "?" : `${n - base >= 0 ? "+" : ""}${n - base}ms`);
const fmtMs = (n) => (n == null || !Number.isFinite(n) ? "n/a" : `${Math.round(n * 10) / 10}ms`);

function printTimeline(title, pressEpoch, settles, rows) {
  console.log(`\n${title}`);
  console.log(
    "  settle: " +
      settles.map((s) => `${s.staff}=${s.ok ? fmtMs(s.ms) : "NOT SETTLED"}`).join("  "),
  );
  const sorted = [...rows].sort((a, b) => a.start - b.start);
  if (!sorted.length) {
    console.log("  (no requests recorded)");
    return;
  }
  for (const r of sorted) {
    console.log(
      `  ${rel(r.start, pressEpoch).padStart(8)} ${String(r.staff || "").padEnd(6)} ${String(r.method).padEnd(4)} ${String(r.path).slice(0, 46).padEnd(46)} ` +
        `start=${rel(r.start, pressEpoch)} first=${rel(r.firstByte, pressEpoch)} end=${rel(r.end, pressEpoch)} status=${r.status == null ? "..." : r.status} ` +
        `envoy=${r.envoy == null ? "-" : r.envoy} len=${r.contentLength == null ? "-" : r.contentLength} bytes=${r.bytes == null ? "-" : r.bytes}` +
        `${r.error ? " err=" + r.error : ""}`,
    );
  }
}

function median(values) {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

async function main() {
  const startedAt = new Date().toISOString();
  let operatorCookie = null;
  const staffs = new Map(); // key -> staff object
  const cookies = {};
  const waves = [];
  let failed = false;
  let exitCode = 0;

  try {
    operatorCookie = await liveOps.operatorLogin(appUrl);
    console.log(`Signed in (operator session; cookie not shown). App: ${appUrl}`);
    if (!(await refuseIfOpenCalls(operatorCookie, "before starting"))) return;

    // Baseline: everyone Available, then let any save settle.
    for (const key of STAFF_KEYS) await postStatus(operatorCookie, key, "Available");
    if (!(await waitAllAvailable(operatorCookie))) console.log("WARNING: not all four reached Available at baseline");
    await sleep(LOCAL ? 1200 : 1800);

    const openStaff = async (key) => {
      const staff = await launchStaff({ staff: key, appUrl, live: !LOCAL });
      await staff.page.locator('select[aria-label="Availability" i]').first().waitFor({ state: "visible", timeout: 25000 });
      await staff.page.evaluate(installProbe);
      await timesHelpers.installHelpers(staff.page);
      // Status-settled predicate: the chosen status is shown, the select is
      // usable again and the pending progress bar is gone (no Call-button or
      // microphone requirement; this probe places no calls).
      await staff.page.evaluate(() => {
        const H = window.__timesHelpers;
        if (!H || H.__probeSettle) return;
        const orig = H.check;
        H.check = (cond, arg) => {
          if (cond === "probeStatusSettled") {
            const sel = H.selectAvail();
            if (!sel || sel.disabled || H.progress()) return false;
            return sel.value === arg;
          }
          return orig(cond, arg);
        };
        H.__probeSettle = true;
      });
      const input = staff.page.getByLabel(/Contact or phone number/i).first();
      await input.waitFor({ state: "visible", timeout: 10000 });
      await input.fill(config.CALLER_FROM);
      // Make sure the page's own status is Available before timing.
      const deadline = Date.now() + 10000;
      for (;;) {
        const cur = await staff.page
          .locator('select[aria-label="Availability" i]')
          .first()
          .inputValue()
          .catch(() => "");
        if (cur === "Available") break;
        if (Date.now() >= deadline) {
          await postStatus(operatorCookie, key, "Available");
          await sleep(300);
          break;
        }
        await sleep(120);
      }
      staffs.set(key, staff);
      console.log(`Opened and signed in staff page: ${key} (${config.STAFF[key].agentId})`);
      return staff;
    };

    const cursors = new Map();
    const collectRows = async (keys) => {
      const out = [];
      for (const key of keys) {
        const staff = staffs.get(key);
        const all = await staff.page.evaluate(() => window.__probe || []).catch(() => []);
        const from = cursors.get(key) || 0;
        for (const r of all.slice(from)) out.push({ ...r, staff: key });
        cursors.set(key, all.length);
      }
      return out;
    };
    const currentCounts = async (keys) => {
      for (const key of keys) {
        const n = await staffs.get(key).page.evaluate(() => (window.__probe || []).length).catch(() => 0);
        cursors.set(key, n);
      }
    };

    const browserWave = async (groupKeys, target, waveNo) => {
      await currentCounts(groupKeys);
      const title = `[browser ${waveNo} | ${groupKeys.length} at once | to ${target}]`;
      const results = await Promise.all(
        groupKeys.map(async (key) => {
          const staff = staffs.get(key);
          const res = await timesHelpers.pressAndWait(staff.page, {
            action: () => staff.page.locator('select[aria-label="Availability" i]').first().selectOption(target),
            condition: "probeStatusSettled",
            arg: target,
            timeoutMs: 30000,
            events: ["change"],
          });
          return { staff: key, ...res };
        }),
      );
      const pressEpoch = Math.min(...results.map((r) => r.pressEpoch || Date.now()));
      const maxDone = Math.max(...results.map((r) => (r.pressEpoch || pressEpoch) + (r.ms || 0)), Date.now());
      await sleep(Math.max(320, 0));
      const rows = (await collectRows(groupKeys)).filter(
        (r) => (r.end == null || r.end >= pressEpoch - 800) && r.start <= maxDone + 700,
      );
      const settles = results.map((r) => ({ staff: r.staff, ok: Boolean(r.ok), ms: r.ms }));
      if (!results.every((r) => r.ok)) failed = true;
      printTimeline(title, pressEpoch, settles, rows);
      waves.push({
        phase: "browser",
        title,
        groupSize: groupKeys.length,
        target,
        pressEpoch,
        settles,
        rows,
      });
    };

    // Browser phase: 1, then 2, then 4 staff pages; Away/Available 5 times each.
    let waveNo = 0;
    for (const groupKeys of GROUPS) {
      for (const key of groupKeys) if (!staffs.has(key)) await openStaff(key);
      if (!(await refuseIfOpenCalls(operatorCookie, `before the ${groupKeys.length}-page group`))) return;
      for (let i = 1; i <= ROUNDS; i += 1) {
        for (const target of ["Away", "Available"]) {
          waveNo += 1;
          await browserWave(groupKeys, target, waveNo);
          await sleep(400);
        }
      }
    }

    // Capture signed-in cookies from each staff browser, then close the
    // browsers so the plain-HTTP phase runs with no browser traffic at all.
    for (const key of STAFF_KEYS) {
      const staff = staffs.get(key);
      try {
        cookies[key] = cookieHeaderFrom(await staff.context.cookies());
      } catch {}
    }
    for (const key of STAFF_KEYS) {
      const staff = staffs.get(key);
      if (!staff) continue;
      await staff.browser.close().catch(() => {});
      staffs.delete(key);
    }
    console.log("\nAll staff browsers closed; running the same four at once by plain HTTP from Node.");

    if (!(await refuseIfOpenCalls(operatorCookie, "before the plain-HTTP phase"))) return;

    const httpWave = async (target, waveNo) => {
      await sleep(300);
      const startEpoch = Date.now();
      const results = await Promise.all(
        STAFF_KEYS.map(async (key) => {
          const cookie = cookies[key] || operatorCookie;
          const post = await postStatus(cookie, key, target);
          const postRow = { ...post.row, staff: key, method: "POST", path: "/api/agent" };
          const get = await rawRequest(appUrl + "/api/state", { headers: { cookie } });
          const getRow = { ...get.row, staff: key, method: "GET", path: "/api/state" };
          return {
            staff: key,
            rows: [postRow, getRow],
            doneAt: getRow.end || Date.now(),
            postOk: postRow.status === 200,
            getOk: getRow.status === 200,
          };
        }),
      );
      const title = `[http ${waveNo} | 4 at once | to ${target}]`;
      const pressEpoch = Math.min(...results.flatMap((r) => r.rows.map((x) => x.start)));
      const rows = results.flatMap((r) => r.rows);
      const settles = results.map((r) => ({
        staff: r.staff,
        ok: r.postOk && r.getOk,
        ms: r.doneAt - pressEpoch,
      }));
      if (!results.every((r) => r.postOk && r.getOk)) failed = true;
      printTimeline(title, pressEpoch, settles, rows);
      waves.push({
        phase: "http",
        title,
        groupSize: 4,
        target,
        pressEpoch: startEpoch,
        settles,
        rows,
      });
    };

    waveNo = 0;
    for (let i = 1; i <= ROUNDS; i += 1) {
      for (const target of ["Away", "Available"]) {
        waveNo += 1;
        await httpWave(target, waveNo);
      }
    }

    // Summary medians.
    const summarize = (phase, groupSize) => {
      const pick = waves.filter((w) => w.phase === phase && w.groupSize === groupSize);
      const settle = pick.flatMap((w) => w.settles.map((s) => s.ms));
      const post = pick
        .flatMap((w) => w.rows.filter((r) => r.method === "POST"))
        .map((r) => (r.firstByte != null && r.start != null ? r.firstByte - r.start : null));
      const postEnd = pick
        .flatMap((w) => w.rows.filter((r) => r.method === "POST"))
        .map((r) => (r.end != null && r.start != null ? r.end - r.start : null));
      return {
        phase,
        groupSize,
        presses: pick.length,
        settleMedian: median(settle),
        postReplyMedian: median(post),
        postEndMedian: median(postEnd),
      };
    };
    const summary = [
      summarize("browser", 1),
      summarize("browser", 2),
      summarize("browser", 4),
      summarize("http", 4),
    ];
    console.log("\nSUMMARY (median ms):");
    for (const s of summary) {
      console.log(
        `  ${s.phase.padEnd(7)} ${String(s.groupSize).padStart(1)} at once  presses=${String(s.presses).padEnd(2)}  settle=${fmtMs(s.settleMedian)}  POST first-byte=${fmtMs(s.postReplyMedian)}  POST done=${fmtMs(s.postEndMedian)}`,
      );
    }
    if (failed) exitCode = 1;

    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    try {
      fs.mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
      const file = path.join(evidenceDir, `probe-status-${stamp}.json`);
      fs.writeFileSync(
        file,
        JSON.stringify({ startedAt, appUrl, rounds: ROUNDS, summary, waves }, null, 2),
        { mode: 0o600 },
      );
      console.log(`Evidence: ${file}`);
    } catch (e) {
      console.log("Evidence write failed: " + String((e && e.message) || e).slice(0, 120));
    }
  } catch (error) {
    failed = true;
    exitCode = exitCode || 1;
    console.log("PROBE ERROR: " + String((error && error.message) || error).slice(0, 240));
  } finally {
    // Always put everyone back to Available.
    if (operatorCookie) {
      try {
        for (const key of STAFF_KEYS) await postStatus(operatorCookie, key, "Available");
        const ok = await waitAllAvailable(operatorCookie, 20000);
        console.log(ok ? "Cleanup: all four staff are Available." : "Cleanup WARNING: not all four confirmed Available.");
        if (!ok) exitCode = exitCode || 1;
      } catch (e) {
        console.log("Cleanup error: " + String((e && e.message) || e).slice(0, 120));
        exitCode = exitCode || 1;
      }
    }
    for (const staff of staffs.values()) {
      await staff.browser.close().catch(() => {});
    }
    console.log(`PROBE-DONE ${failed ? "WITH PROBLEMS" : "OK"} (no calls were placed)`);
    process.exit(exitCode);
  }
}

main();
