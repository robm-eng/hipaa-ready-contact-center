import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "../lib/db.mjs";
import { GET as auditGET } from "../app/api/audit/route.js";
import { seedCenterRecords, signedInUser } from "./helpers/person.mjs";
import { PAGE_VERSION_HEADER, pageVersion } from "../lib/page-version.mjs";

process.env.CC_LOCAL_DB_PATH = ":memory:";
import { ACTIVITY_TYPES } from "../lib/activity.mjs";
import { permissionsForRole } from "../lib/roles.mjs";
import { whenRange, buildAuditQuery } from "../components/access/activity-view.mjs";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const swc = require("next/dist/build/swc");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const jsxRuntime = require("react/jsx-runtime");

function compile(file) {
  const source = readFileSync(file, "utf8");
  return swc.transformSync(source, {
    filename: file,
    jsc: {
      parser: { syntax: "ecmascript", jsx: true },
      target: "es2022",
      transform: { react: { runtime: "automatic" } },
    },
    module: { type: "commonjs" },
  }).code;
}

const moduleCache = new Map();
function loadFile(file) {
  if (moduleCache.has(file)) return moduleCache.get(file).exports;
  if (file.endsWith(".mjs")) return require(file);
  if (file.endsWith(".css")) return {};
  const module = { exports: {} };
  moduleCache.set(file, module);
  const code = compile(file);
  const localRequire = (id) => {
    if (id === "react") return React;
    if (id === "react/jsx-runtime") return jsxRuntime;
    if (id.startsWith(".")) {
      const base = path.resolve(path.dirname(file), id);
      for (const candidate of [
        base,
        base + ".jsx",
        base + ".mjs",
        base + ".js",
        base + ".css",
      ]) {
        if (existsSync(candidate) && statSync(candidate).isFile()) {
          return loadFile(candidate);
        }
      }
    }
    return require(id);
  };
  new Function("require", "module", "exports", code)(
    localRequire,
    module,
    module.exports,
  );
  return module.exports;
}

const Settings = loadFile(path.join(root, "components/workspace/Settings.jsx")).default;

function desk() {
  return {
    s: {
      queues: [],
      signatureEnforced: true,
      settings: { connectionId: "", fromNumber: "" },
      testRun: null,
    },
    state: { signatureEnforced: true, testRun: null },
    agent: { id: "agt_maya", endpoint_value: "" },
    staff: [],
    post: () => {},
    live: false,
    disabled: false,
    call: null,
    wrap: null,
    softphoneOn: false,
  };
}

function renderSettings(props = {}) {
  return renderToStaticMarkup(
    React.createElement(Settings, {
      d: desk(),
      privacy: false,
      dirtyRef: { current: false },
      ...props,
    }),
  );
}

test("Activity log appears in Setup only for roles that can read the audit", () => {
  const admin = renderSettings({
    access: {
      person: { id: "person_1", role: "admin", display_name: "Avery Admin" },
      permissions: permissionsForRole([], "admin"),
    },
    section: "activity",
  });
  assert.match(admin, /<h2>Activity log<\/h2>/);
  assert.match(admin, /Loading activity/);

  const supervisor = renderSettings({
    access: {
      person: { id: "person_2", role: "supervisor", display_name: "Luis Ortega" },
      permissions: permissionsForRole([], "supervisor"),
    },
  });
  assert.equal(supervisor.includes("Activity log"), false);

  const auditOnly = renderSettings({
    access: {
      person: { id: "person_4", role: "role_auditor", display_name: "Ari Auditor" },
      permissions: ["audit:read"],
    },
    section: "activity",
  });
  assert.match(auditOnly, /<h2>Activity log<\/h2>/);
  assert.equal(auditOnly.includes("No setup changes are available"), false);

  const agent = renderSettings({
    access: {
      person: { id: "person_3", role: "agent", display_name: "Maya Chen" },
      permissions: permissionsForRole([], "agent"),
    },
  });
  assert.equal(agent.includes("Activity log"), false);
  assert.equal(agent.includes("access-activity"), false);

  const legacy = renderSettings();
  assert.equal(legacy.includes("Activity log"), false);

  const privacy = renderSettings({
    privacy: true,
    access: {
      person: { id: "person_1", role: "admin", display_name: "Avery Admin" },
      permissions: permissionsForRole([], "admin"),
    },
  });
  assert.equal(privacy.includes("Activity log"), false);

  const settings = readFileSync("components/workspace/Settings.jsx", "utf8");
  assert.match(settings, /canUseButton/);
  assert.match(settings, /auditRead/);
  const screen = readFileSync("components/access/ActivityLog.jsx", "utf8");
  assert.match(screen, /\/api\/audit/);
  for (const text of ["Person", "What happened", "When", "Show more", "Try again"]) {
    assert.ok(screen.includes(text), `ActivityLog has ${text}`);
  }
  assert.match(screen, /No activity/);
  assert.match(screen, /Loading activity/);
});

test("activity filters send the viewer's local day start and end as exact ISO moments", () => {
  const prior = process.env.TZ;
  process.env.TZ = "America/New_York";
  try {
    const now = new Date("2026-12-26T04:30:00.000Z"); // Dec 25, 2026 11:30 PM in New York
    assert.deepEqual(whenRange("any", now), {});
    assert.deepEqual(whenRange("today", now), {
      from: "2026-12-25T05:00:00.000Z",
      to: "2026-12-26T05:00:00.000Z",
    });
    assert.deepEqual(whenRange("7d", now), {
      from: "2026-12-19T05:00:00.000Z",
      to: "2026-12-26T05:00:00.000Z",
    });
    assert.deepEqual(whenRange("30d", now), {
      from: "2026-11-26T05:00:00.000Z",
      to: "2026-12-26T05:00:00.000Z",
    });
    assert.equal(buildAuditQuery({ person: "", type: "", when: "any" }), "");
    const today = new URLSearchParams(
      buildAuditQuery({ person: "person_a", type: "People", when: "today" }, now),
    );
    assert.equal(today.get("person"), "person_a");
    assert.equal(today.get("type"), "People");
    assert.equal(today.get("from"), "2026-12-25T05:00:00.000Z");
    assert.equal(today.get("to"), "2026-12-26T05:00:00.000Z");
    const week = new URLSearchParams(
      buildAuditQuery({ person: "", type: "Sign-in", when: "7d", cursor: "42" }, now),
    );
    assert.equal(week.get("type"), "Sign-in");
    assert.equal(week.get("from"), "2026-12-19T05:00:00.000Z");
    assert.equal(week.get("to"), "2026-12-26T05:00:00.000Z");
    assert.equal(week.get("cursor"), "42");
  } finally {
    if (prior === undefined) delete process.env.TZ;
    else process.env.TZ = prior;
  }
});

test("GET /api/audit keeps an 8:30 PM New York entry on its viewer-local day", async () => {
  const admin = await signedInUser({ username: "screen.ny", role: "admin" });
  await sql("delete from audit_log");
  const prior = process.env.TZ;
  process.env.TZ = "America/New_York";
  try {
    const now = new Date("2026-12-26T04:30:00.000Z"); // Dec 25, 2026 11:30 PM in New York
    const insert = (action, at) =>
      sql(
        "insert into audit_log (user_id, role, action, resource, detail, ip, created_at) values ($1,$2,$3,$4,$5,$6,$7)",
        [admin.id, "admin", action, null, null, null, at],
      );
    // 8:30 PM Dec 24 in New York is 01:30 UTC Dec 25; it belongs to yesterday.
    await insert("auth.logout", "2026-12-25T01:30:00.000Z");
    // 3:00 AM Dec 26 in New York is 08:00 UTC Dec 26; it belongs to tomorrow.
    await insert("ivr.published", "2026-12-26T08:00:00.000Z");
    // 8:30 PM Dec 25 in New York is 01:30 UTC Dec 26.
    await insert("auth.login", "2026-12-26T01:30:00.000Z");
    // 3:00 AM Dec 25 in New York is 08:00 UTC Dec 25.
    await insert("user.reset", "2026-12-25T08:00:00.000Z");
    const range = whenRange("today", now);
    const query = new URLSearchParams(range).toString();
    const response = await auditGET(
      new Request(`http://127.0.0.1:3100/api/audit?${query}`, {
        headers: {
          host: "127.0.0.1:3100",
          cookie: admin.cookie,
          [PAGE_VERSION_HEADER]: pageVersion(),
        },
      }),
    );
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.deepEqual(
      body.entries.map((entry) => entry.action),
      ["user.reset", "auth.login"],
    );
    assert.equal(body.entries[1].at, "2026-12-26T01:30:00.000Z");
  } finally {
    if (prior === undefined) delete process.env.TZ;
    else process.env.TZ = prior;
  }
});

test("GET /api/audit returns filter choices for people and types", async () => {
  const admin = await signedInUser({ username: "screen.admin", role: "admin" });
  await sql("delete from audit_log");
  const personKey = "person:person_activity_list";
  await seedCenterRecords({
    [personKey]: {
      id: "person_activity_list",
      username: "maya.list",
      display_name: "Maya List",
      role: "agent",
      active: false,
    },
  });
  try {
    await sql(
      "insert into audit_log (user_id, role, action, resource, detail, ip, created_at) values ($1,$2,$3,$4,$5,$6,$7)",
      ["person_activity_list", "agent", "auth.login", null, null, null, "2026-06-01T10:00:00.000Z"],
    );
    const response = await auditGET(
      new Request("http://127.0.0.1:3100/api/audit", {
        headers: {
          host: "127.0.0.1:3100",
          cookie: admin.cookie,
          [PAGE_VERSION_HEADER]: pageVersion(),
        },
      }),
    );
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.deepEqual(body.types, [...ACTIVITY_TYPES]);
    const maya = body.people.find((person) => person.id === "person_activity_list");
    assert.deepEqual(maya, { id: "person_activity_list", name: "Maya List" });
    const ids = body.people.map((person) => person.id);
    assert.equal(new Set(ids).size, ids.length);
  } finally {
    await seedCenterRecords({ [personKey]: null });
  }
});

test("filter people list comes only with the first audit page, not on Show more", async () => {
  const admin = await signedInUser({ username: "screen.pages", role: "admin" });
  await sql("delete from audit_log");
  for (let i = 1; i <= 51; i += 1) {
    await sql(
      "insert into audit_log (user_id, role, action, resource, detail, ip, created_at) values ($1,$2,$3,$4,$5,$6,$7)",
      [admin.id, "admin", "auth.login", null, null, null, `2026-06-01T10:${String(i).padStart(2, "0")}:00.000Z`],
    );
  }
  const headers = {
    host: "127.0.0.1:3100",
    cookie: admin.cookie,
    [PAGE_VERSION_HEADER]: pageVersion(),
  };
  const first = await auditGET(
    new Request("http://127.0.0.1:3100/api/audit", { headers }),
  );
  assert.equal(first.status, 200);
  const page1 = await first.json();
  assert.equal(page1.entries.length, 50);
  assert.ok(Array.isArray(page1.people));
  assert.ok(page1.people.some((person) => person.id === admin.id));
  const next = await auditGET(
    new Request(`http://127.0.0.1:3100/api/audit?cursor=${page1.nextCursor}`, { headers }),
  );
  assert.equal(next.status, 200);
  const page2 = await next.json();
  assert.equal(page2.entries.length, 1);
  assert.equal("people" in page2, false);

  const source = readFileSync("components/access/ActivityLog.jsx", "utf8");
  const showMore = source.slice(
    source.indexOf("async function showMore"),
    source.indexOf("\n  return ("),
  );
  assert.ok(showMore.length > 0);
  assert.equal(showMore.includes("setPeople"), false);
});
