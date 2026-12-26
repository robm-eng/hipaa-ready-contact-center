import http from "node:http";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { AGENTS, PATHS } from "./config.mjs";
import { SwarmController } from "./controller.mjs";
import { summarizeCoverage } from "./coverage.mjs";
import { calculateReadiness, generateReport } from "./report.mjs";

function sendJson(res, status, data) {
  const body = JSON.stringify(data, null, 2);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(body);
}

function sendHtml(res, html) {
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'",
  });
  res.end(html);
}

export function dashboardHtml() {
  const agentRows = Object.values(AGENTS)
    .map((a) => `<tr><td>${a.name}</td><td>${a.job}</td><td>${a.writesCode ? "yes" : "no"}</td><td><code>${a.model}</code></td></tr>`)
    .join("");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Contact Center Swarm — read-only dashboard</title>
<style>
:root { color-scheme: light dark; --bg:#f7f8fa; --card:#fff; --text:#16202a; --muted:#5a6875; --line:#d9e0e7; --accent:#0b6e4f; }
@media (prefers-color-scheme: dark) { :root { --bg:#0f151b; --card:#17212a; --text:#eef3f7; --muted:#9fb0bf; --line:#2a3945; --accent:#6ee7b7; } }
* { box-sizing: border-box; }
body { margin:0; font:14px/1.45 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif; background:var(--bg); color:var(--text); }
header { padding:20px 24px 12px; border-bottom:1px solid var(--line); background:var(--card); }
h1 { margin:0 0 4px; font-size:20px; }
h2 { font-size:15px; margin:0 0 10px; }
p { margin:4px 0; color:var(--muted); }
main { display:grid; gap:16px; padding:20px 24px 40px; max-width:1280px; margin:0 auto; grid-template-columns:repeat(auto-fit,minmax(300px,1fr)); }
section { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:16px; min-width:0; }
section.wide { grid-column:1/-1; }
table { width:100%; border-collapse:collapse; font-size:13px; }
th,td { text-align:left; padding:6px 8px; border-bottom:1px solid var(--line); vertical-align:top; }
th { color:var(--muted); font-weight:600; }
code,pre { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:12px; }
pre { white-space:pre-wrap; word-break:break-word; margin:0; max-height:420px; overflow:auto; }
.stat { font-size:26px; font-weight:650; }
.pill { display:inline-block; padding:2px 8px; border-radius:999px; border:1px solid var(--line); font-size:12px; }
.banner { padding:8px 24px; background:#fff4d6; color:#3a2a00; border-bottom:1px solid #e6c86e; }
@media (prefers-color-scheme: dark) { .banner { background:#3a2f12; color:#f8e7b0; border-color:#6e5a24; } }
</style>
</head>
<body>
<header>
  <h1>Contact Center Swarm</h1>
  <p>Read-only local dashboard on 127.0.0.1:3199. Mutations are disabled; use the CLI for control.</p>
</header>
<div class="banner">Read-only view. No live calls, SMS, faxes, pushes, or deployments are performed from this page.</div>
<main>
  <section><h2>Swarm state</h2><div class="stat" id="state">…</div><p id="reason"></p><p id="gate"></p></section>
  <section><h2>Tasks</h2><div id="tasks">Loading…</div></section>
  <section><h2>Running workers</h2><div id="workers">Loading…</div></section>
  <section><h2>Coverage</h2><div id="coverage">Loading…</div></section>
  <section><h2>Readiness (controller-computed)</h2><div id="readiness">Loading…</div></section>
  <section class="wide"><h2>Agents</h2><table><thead><tr><th>Agent</th><th>Job</th><th>Writes code</th><th>Model</th></tr></thead><tbody>${agentRows}</tbody></table></section>
  <section class="wide"><h2>Latest report</h2><pre id="report">Loading…</pre></section>
</main>
<script>
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
async function get(path) { const r = await fetch(path); if (!r.ok) throw new Error(r.status); return r.json(); }
async function refresh() {
  try {
    const s = await get("/api/status");
    document.getElementById("state").textContent = s.state;
    document.getElementById("reason").textContent = s.pause_reason || "No pause reason";
    document.getElementById("gate").textContent = "Live-test gate: " + s.live_gate;
    const t = await get("/api/tasks");
    document.getElementById("tasks").innerHTML = Object.entries(t.tasks.reduce((a,x)=>{a[x.status]=(a[x.status]||0)+1;return a;},{})).map(([k,v])=>'<span class="pill">'+esc(k)+': '+v+'</span>').join(" ") || "No tasks";
    const w = await get("/api/workers");
    document.getElementById("workers").innerHTML = w.running.length ? '<table><thead><tr><th>Agent</th><th>Task</th><th>PID</th><th>Session</th></tr></thead><tbody>' + w.running.map(x=>'<tr><td>'+esc(x.agent)+'</td><td>'+esc(x.task_id)+'</td><td>'+esc(x.pid)+'</td><td><code>'+esc(x.session_id)+'</code></td></tr>').join("") + '</tbody></table>' : "No running workers";
    const c = await get("/api/coverage");
    document.getElementById("coverage").innerHTML = '<div class="stat">'+esc(c.summary.total)+'</div><p>'+Object.entries(c.summary.byStatus).map(([k,v])=>esc(k)+": "+v).join(", ")+'</p>';
    const r = await get("/api/readiness");
    document.getElementById("readiness").innerHTML = '<table><tbody>' + Object.entries(r.stages).map(([k,v])=>'<tr><td>'+esc(k)+'</td><td>'+esc(v.status)+'</td></tr>').join("") + '</tbody></table>';
    const rep = await get("/api/report");
    document.getElementById("report").textContent = rep.markdown || "No report yet";
  } catch (e) {
    document.getElementById("report").textContent = "Dashboard refresh failed: " + e.message;
  }
}
refresh();
setInterval(refresh, 3000);
</script>
</body>
</html>`;
}

export function createDashboardServer({ root = PATHS.root, dbPath = PATHS.db } = {}) {
  const server = http.createServer((req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.setHeader("allow", "GET, HEAD");
      return sendJson(res, 405, { error: "read_only_dashboard" });
    }
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = url.pathname;
    let controller;
    try {
      if (!existsSync(dbPath)) {
        return sendJson(res, 503, { error: "swarm db not initialized" });
      }
      controller = new SwarmController({ root, dbPath, readOnly: true, seed: false });
      if (pathname === "/") return sendHtml(res, dashboardHtml());
      if (pathname === "/api/status") return sendJson(res, 200, controller.getStatus());
      if (pathname === "/api/tasks") return sendJson(res, 200, { tasks: controller.store.listTasks() });
      if (pathname === "/api/workers") {
        return sendJson(res, 200, {
          running: controller.runningWorkers(),
          all: controller.store.listWorkers(),
          attempts: controller.store.listAttempts().slice(-50),
        });
      }
      if (pathname === "/api/agents") {
        return sendJson(res, 200, {
          agents: Object.values(AGENTS),
          workers: controller.store.listWorkers(),
        });
      }
      if (pathname === "/api/coverage") {
        const rows = controller.store.listCoverage();
        return sendJson(res, 200, { summary: summarizeCoverage(rows), rows: url.searchParams.get("full") === "1" ? rows : rows.slice(0, 500) });
      }
      if (pathname === "/api/readiness") {
        return sendJson(res, 200, calculateReadiness(controller));
      }
      if (pathname === "/api/report") {
        const md = existsSync(PATHS.latestReport) ? readFileSync(PATHS.latestReport, "utf8") : "";
        return sendJson(res, 200, { markdown: md });
      }
      return sendJson(res, 404, { error: "not_found" });
    } catch (error) {
      return sendJson(res, 500, { error: String(error?.message || error) });
    } finally {
      try {
        controller?.close();
      } catch {
        // ignore
      }
    }
  });
  return server;
}

export async function startDashboard({ port = Number(process.env.CC_SWARM_DASHBOARD_PORT || 3199), host = "127.0.0.1", root = PATHS.root, dbPath = PATHS.db } = {}) {
  const server = createDashboardServer({ root, dbPath });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });
  const address = server.address();
  return { server, host, port: typeof address === "object" ? address.port : port };
}
