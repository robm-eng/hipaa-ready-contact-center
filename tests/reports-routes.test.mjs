import test from "node:test";
import assert from "node:assert/strict";

process.env.CC_LOCAL_DB_PATH = ":memory:";
delete process.env.CC_OPERATOR_PASSWORD;
for (const key of [
  "TELNYX_API_KEY",
  "TELNYX_PUBLIC_KEY",
  "TELNYX_CONNECTION_ID",
  "TELNYX_FROM_NUMBER",
]) {
  delete process.env[key];
}

const { sql } = await import("../lib/db.mjs");
const { listAudit } = await import("../lib/auth.mjs");
const { signedInUser } = await import("./helpers/person.mjs");
const { MemoryStore } = await import("../lib/center/store.mjs");
const { openApp, closeApp } = await import("../lib/center/app.mjs");
const { SqliteHistoryStore } = await import("../lib/history/store.mjs");
const { PAGE_VERSION_HEADER, pageVersion } = await import("../lib/page-version.mjs");
const { GET: reportsGET } = await import("../app/api/reports/route.js");
const { GET: callsGET } = await import("../app/api/reports/calls/route.js");
const { GET: exportGET } = await import("../app/api/reports/export/route.js");

// Dec 24 2026, 12:00 in New York.
const NOW = Date.UTC(2026, 11, 24, 17, 0, 0);
const iso = (ms) => new Date(ms).toISOString();
const at = (minutes) => iso(NOW + minutes * 60 * 1000);

function req(url, { cookie } = {}) {
  const headers = {
    host: "127.0.0.1:3100",
    "content-type": "application/json",
    [PAGE_VERSION_HEADER]: pageVersion(),
  };
  if (cookie) headers.cookie = cookie;
  return new Request(url, { method: "GET", headers });
}

async function resetTables() {
  for (const table of [
    "call_history_legs",
    "call_history",
    "shift_log",
    "audit_log",
    "auth_sessions",
    "login_attempts",
    "users",
  ]) {
    await sql(`delete from ${table}`).catch(() => {});
  }
}

async function makeUser({ username, role, agentId = null }) {
  const signed = await signedInUser({ username, displayName: username, role, staffId: agentId });
  return { cookie: signed.cookie, token: signed.cookie, role };
}

function finishedCall(id, overrides = {}) {
  return {
    id,
    direction: "inbound",
    caller_number: "+14155550181",
    caller_label: "Jordan Alvarez",
    state: "ended",
    agent_id: "agt_maya",
    queue_id: "q_intake",
    created_at: at(-40),
    queue_entered_at: at(-40),
    connected_at: at(-30),
    ended_at: at(-10),
    updated_at: at(-10),
    disposition: "Resolved",
    disposition_at: at(-5),
    parts: [
      {
        id: `p_${id}_maya`,
        agent_id: "agt_maya",
        name: "Maya",
        role: "owner",
        started_at: at(-30),
        ended_at: at(-10),
        outcome: "Resolved",
        recorded_at: at(-5),
      },
    ],
    waits: [
      {
        line_id: "q_intake",
        line_name: "Intake",
        entered_at: at(-40),
        ended_at: at(-30),
        how: "answered",
      },
    ],
    ...overrides,
  };
}

function finishedEntry(call) {
  return {
    id: call.id,
    call,
    legs: [{ id: `leg_${call.id}`, work_item_id: call.id }],
    finishedAt: Date.parse(call.ended_at),
  };
}

async function withNow(clock, fn) {
  const original = Date.now;
  Date.now = () => clock;
  try {
    return await fn();
  } finally {
    Date.now = original;
  }
}

test("reports routes: saved facts + pending ended call, totals match list, names only on page, audit, CSV", async () => {
  await resetTables();
  const originalNow = Date.now;
  try {
    await withNow(NOW, async () => {
      const stored = finishedCall("c1");
      const pending = finishedCall("c2", {
        caller_label: "Pending Name",
        caller_number: "+14155550182",
        queue_entered_at: at(-20),
        created_at: at(-20),
        connected_at: at(-12),
        ended_at: at(-2),
        updated_at: at(-2),
        disposition_at: at(-1),
        parts: [
          {
            id: "p_c2_maya",
            agent_id: "agt_maya",
            name: "Maya",
            role: "owner",
            started_at: at(-12),
            ended_at: at(-2),
            outcome: "Resolved",
            recorded_at: at(-1),
          },
        ],
        waits: [
          {
            line_id: "q_intake",
            line_name: "Intake",
            entered_at: at(-20),
            ended_at: at(-12),
            how: "answered",
          },
        ],
      });
      await new SqliteHistoryStore().write([finishedEntry(stored)]);
      await new SqliteHistoryStore().write([
        {
          id: "history:shift:1",
          kind: "shift",
          finishedAt: NOW,
          shift: { agent_id: "agt_maya", at: at(-60), working: true },
        },
        {
          id: "history:shift:2",
          kind: "shift",
          finishedAt: NOW,
          shift: { agent_id: "agt_maya", at: at(10), working: false },
        },
      ]);
      const records = { "call:c2": pending };
      await openApp({
        store: new MemoryStore({ records, version: 1 }),
        clock: () => NOW,
        start: false,
      });
      try {
        const agent = await makeUser({ username: "rep.agent", role: "agent", agentId: "agt_maya" });
        const supervisor = await makeUser({ username: "rep.sup", role: "supervisor" });
        const admin = await makeUser({ username: "rep.admin", role: "admin" });

        // No permission is refused before any read.
        assert.equal(
          (await reportsGET(req("http://127.0.0.1:3100/api/reports?period=today", { cookie: agent.cookie }))).status,
          403,
        );
        assert.equal(
          (await callsGET(req("http://127.0.0.1:3100/api/reports/calls?period=today&measure=answered&scope=all", { cookie: agent.cookie }))).status,
          403,
        );
        assert.equal(
          (await exportGET(req("http://127.0.0.1:3100/api/reports/export?period=today", { cookie: agent.cookie }))).status,
          403,
        );

        const summaryRes = await reportsGET(req("http://127.0.0.1:3100/api/reports?period=today", { cookie: supervisor.cookie }));
        assert.equal(summaryRes.status, 200);
        const summary = await summaryRes.json();
        assert.equal(summary.period, "today");
        assert.equal(summary.from, "2026-12-24");
        assert.equal(summary.to, "2026-12-24");
        assert.equal(summary.zone, "America/New_York");
        assert.equal(summary.goalSeconds, 30);
        assert.equal(summary.calls, 2);
        assert.equal(summary.lines[0].offered, 2);
        assert.equal(summary.lines[0].answered, 2);
        assert.equal(summary.lines[0].averageWait, 540);

        const listRes = await callsGET(
          req("http://127.0.0.1:3100/api/reports/calls?period=today&measure=answered&scope=line:q_intake&page=1", { cookie: supervisor.cookie }),
        );
        assert.equal(listRes.status, 200);
        const list = await listRes.json();
        assert.equal(list.value, summary.lines[0].answered);
        assert.equal(list.totalRows, 2);
        assert.equal(list.rows.length, 2);
        assert.equal(list.rows.find((row) => row.callId === "c1").callerName, "Jordan Alvarez");
        assert.equal(list.rows.find((row) => row.callId === "c2").callerName, null);

        // Wrong input is 400 before reading.
        for (const bad of [
          "/api/reports?period=year",
          "/api/reports/calls?period=today&measure=nope&scope=all",
          "/api/reports/calls?period=today&measure=answered&scope=team:x",
          "/api/reports/calls?period=today&measure=answered&scope=all&page=0",
          "/api/reports/export?period=bad",
        ]) {
          const handler = bad.startsWith("/api/reports/calls")
            ? callsGET
            : bad.startsWith("/api/reports/export")
              ? exportGET
              : reportsGET;
          const res = await handler(req(`http://127.0.0.1:3100${bad}`, { cookie: supervisor.cookie }));
          assert.equal(res.status, 400, bad);
        }

        const exportRes = await exportGET(req("http://127.0.0.1:3100/api/reports/export?period=today", { cookie: admin.cookie }));
        assert.equal(exportRes.status, 200);
        assert.match(exportRes.headers.get("content-type"), /text\/csv/);
        assert.match(exportRes.headers.get("content-disposition"), /attachment/);
        const csv = await exportRes.text();
        assert.ok(csv.includes("By line"));
        assert.ok(csv.includes("By person"));
        assert.ok(csv.includes("Outcomes"));
        assert.ok(csv.includes("Day 2026-12-24"));
        assert.equal(csv.includes("Jordan Alvarez"), false);
        assert.equal(csv.includes("Pending Name"), false);
        assert.equal(csv.includes("+14155550181"), false);

        const audit = await listAudit();
        assert.ok(audit.some((entry) => entry.action === "reports.viewed"));
        assert.ok(audit.some((entry) => entry.action === "reports.exported"));
        for (const entry of audit) {
          const text = JSON.stringify(entry);
          assert.equal(text.includes("Jordan Alvarez"), false);
          assert.equal(text.includes("+14155550181"), false);
        }
      } finally {
        await closeApp();
      }
    });
  } finally {
    Date.now = originalNow;
    await resetTables();
  }
});

test("reports routes: names come from saved call, then Center, then Removed; never ids", async () => {
  await resetTables();
  const originalNow = Date.now;
  try {
    await withNow(NOW, async () => {
      const today = finishedCall("c_names", {
        queue_id: "q_today",
        line_id: "q_today",
        waits: [
          {
            line_id: "q_today",
            line_name: null,
            entered_at: at(-40),
            ended_at: at(-30),
            how: "answered",
          },
        ],
        parts: [
          {
            id: "p_names",
            agent_id: "agt_maya",
            name: null,
            role: "owner",
            started_at: at(-30),
            ended_at: at(-10),
            outcome: "Resolved",
            recorded_at: at(-5),
          },
        ],
      });
      const removed = finishedCall("c_removed", {
        queue_id: "q_removed",
        line_id: "q_removed",
        connected_at: at(-28),
        ended_at: at(-15),
        updated_at: at(-15),
        disposition_at: at(-11),
        waits: [
          {
            line_id: "q_removed",
            line_name: null,
            entered_at: at(-38),
            ended_at: at(-28),
            how: "answered",
          },
        ],
        parts: [
          {
            id: "p_removed",
            agent_id: "agt_gone",
            name: null,
            role: "owner",
            started_at: at(-28),
            ended_at: at(-15),
            outcome: "Resolved",
            recorded_at: at(-11),
          },
        ],
      });
      await new SqliteHistoryStore().write([finishedEntry(today), finishedEntry(removed)]);
      await openApp({
        store: new MemoryStore({
          records: {
            "queue:q_today": { id: "q_today", name: "Today Line" },
            "person:p_maya": {
              id: "p_maya",
              staff_id: "agt_maya",
              display_name: "Today Maya",
              active: true,
            },
          },
          version: 1,
        }),
        clock: () => NOW,
        start: false,
      });
      try {
        const supervisor = await makeUser({ username: "rep.names", role: "supervisor" });
        const summaryRes = await reportsGET(
          req("http://127.0.0.1:3100/api/reports?period=today", { cookie: supervisor.cookie }),
        );
        const summary = await summaryRes.json();
        assert.equal(summaryRes.status, 200);
        assert.equal(summary.lines.find((row) => row.id === "q_today").name, "Today Line");
        assert.equal(summary.lines.find((row) => row.id === "q_removed").name, "Removed line");
        assert.equal(summary.people.find((row) => row.id === "agt_maya").name, "Today Maya");
        assert.equal(summary.people.find((row) => row.id === "agt_gone").name, "Removed person");
        const listRes = await callsGET(
          req("http://127.0.0.1:3100/api/reports/calls?period=today&measure=answered&scope=all&page=1", {
            cookie: supervisor.cookie,
          }),
        );
        const list = await listRes.json();
        const row = (callId) => list.rows.find((item) => item.callId === callId);
        assert.equal(row("c_names").lineName, "Today Line");
        assert.equal(row("c_names").agentName, "Today Maya");
        assert.equal(row("c_removed").lineName, "Removed line");
        assert.equal(row("c_removed").agentName, "Removed person");
        const lineRes = await callsGET(
          req("http://127.0.0.1:3100/api/reports/calls?period=today&measure=answered&scope=line:q_removed", {
            cookie: supervisor.cookie,
          }),
        );
        assert.equal((await lineRes.json()).scopeName, "Removed line");
        const personRes = await callsGET(
          req("http://127.0.0.1:3100/api/reports/calls?period=today&measure=calls&scope=person:agt_gone", {
            cookie: supervisor.cookie,
          }),
        );
        assert.equal((await personRes.json()).scopeName, "Removed person");
        const exportRes = await exportGET(
          req("http://127.0.0.1:3100/api/reports/export?period=today", { cookie: supervisor.cookie }),
        );
        const csv = await exportRes.text();
        assert.ok(csv.includes("Today Line"));
        assert.ok(csv.includes("Removed line"));
        assert.ok(csv.includes("Today Maya"));
        assert.ok(csv.includes("Removed person"));
        for (const id of ["q_today", "q_removed", "agt_maya", "agt_gone"]) {
          assert.equal(csv.includes(id), false, id);
        }
      } finally {
        await closeApp();
      }
    });
  } finally {
    Date.now = originalNow;
    await resetTables();
  }
});

test("reports routes: caller names are read only for the 50 rows of one page", async () => {
  await resetTables();
  const originalNow = Date.now;
  try {
    await withNow(NOW, async () => {
      const entries = [];
      for (let index = 0; index < 60; index += 1) {
        const call = finishedCall(`bulk_${String(index).padStart(3, "0")}`, {
          caller_number: `+1415555${String(index).padStart(4, "0")}`,
          caller_label: `Caller ${index}`,
          ended_at: at(-10 - index / 60),
          updated_at: at(-10 - index / 60),
        });
        entries.push(finishedEntry(call));
      }
      await new SqliteHistoryStore().write(entries);
      await openApp({
        store: new MemoryStore({ records: {}, version: 1 }),
        clock: () => NOW,
        start: false,
      });
      try {
        const supervisor = await makeUser({ username: "rep.pages", role: "supervisor" });
        const page1 = await callsGET(
          req("http://127.0.0.1:3100/api/reports/calls?period=today&measure=calls&scope=all&page=1", { cookie: supervisor.cookie }),
        );
        const data1 = await page1.json();
        assert.equal(data1.totalRows, 60);
        assert.equal(data1.pageSize, 50);
        assert.equal(data1.rows.length, 50);
        assert.equal(data1.pages, 2);
        assert.ok(data1.rows.every((row) => /^Caller \d+$/.test(row.callerName)));
        const page2 = await callsGET(
          req("http://127.0.0.1:3100/api/reports/calls?period=today&measure=calls&scope=all&page=2", { cookie: supervisor.cookie }),
        );
        const data2 = await page2.json();
        assert.equal(data2.rows.length, 10);
        assert.ok(data2.rows.every((row) => /^Caller \d+$/.test(row.callerName)));
        assert.equal(new Set([...data1.rows, ...data2.rows].map((row) => row.callId)).size, 60);
      } finally {
        await closeApp();
      }
    });
  } finally {
    Date.now = originalNow;
    await resetTables();
  }
});
