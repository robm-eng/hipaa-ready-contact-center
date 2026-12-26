import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

process.env.CC_LOCAL_DB_PATH = ":memory:";
delete process.env.CC_OPERATOR_PASSWORD;
for (const key of [
  "TELNYX_API_KEY",
  "TELNYX_PUBLIC_KEY",
  "CC_SUPPORT_CONTACT",
  "CC_RECORDING_BUCKET",
  "CC_RECORDING_REGION",
  "CC_RECORDING_ENDPOINT",
]) {
  delete process.env[key];
}

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const swc = require("next/dist/build/swc");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const jsxRuntime = require("react/jsx-runtime");

function compile(relPath) {
  const file = path.join(root, relPath);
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

function evaluate(relPath, deps = {}) {
  const code = compile(relPath);
  const module = { exports: {} };
  const localRequire = (id) => {
    if (Object.prototype.hasOwnProperty.call(deps, id)) return deps[id];
    if (id === "react") return React;
    if (id === "react/jsx-runtime") return jsxRuntime;
    throw new Error("unexpected import " + id + " from " + relPath);
  };
  new Function("require", "module", "exports", code)(
    localRequire,
    module,
    module.exports,
  );
  return module.exports;
}

const Kit = {
  Box: ({ title, children }) =>
    React.createElement("section", null, React.createElement("h2", null, title), children),
  State: ({ tone = "", children }) =>
    React.createElement("span", { className: "state " + tone }, children),
};
const { hasPermission, viewerPermissions } = await import("../lib/access.mjs");

const BANNED_WORDS = [
  "webhook",
  "API",
  "credential",
  "endpoint",
  "SIP",
  "E.164",
  "Telnyx",
  "relay",
  "softphone",
  "polling",
  "CC_",
  "TELNYX_",
  "server key",
  "Call Control",
  "simulated",
];

const model = await import("../components/workspace/model.mjs");
const Settings = evaluate("components/workspace/Settings.jsx", {
  react: React,
  "./useDesk": { request: async () => ({}) },
  "./Kit": Kit,
  "./model.mjs": model,
  "../../lib/staff-phone.mjs": require(path.join(root, "lib/staff-phone.mjs")),
  "../../lib/phone.mjs": require(path.join(root, "lib/phone.mjs")),
  "../../lib/access.mjs": { hasPermission, viewerPermissions },
  "./scroll-fade.mjs": await import("../components/workspace/scroll-fade.mjs"),
  "../access/PeoplePanel": () => null,
  "../access/RolesPanel": () => null,
  "../access/ActivityLog": () => null,
  "../lines/LineLimitsForm": { default: () => null },
  "../menu/PhoneMenu": { default: () => null },
  "./Recording": { RecordingSettings: () => null },
  "../lines/LineStaffForm": { default: () => null },
  "./setup-sections.mjs": {
    SETUP_SECTIONS: [],
    setupSectionsFor: () => [],
  },
});

function text(markup) {
  return markup
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

const baseDesk = {
  s: { settings: {} },
  state: { signatureEnforced: true },
  agent: { id: "agt_maya", display_name: "Maya", endpoint_value: "" },
  post: async () => true,
  live: true,
  disabled: false,
  call: null,
  wrap: null,
  softphoneOn: true,
};

function privacyText(privacyInfo) {
  const markup = renderToStaticMarkup(
    React.createElement(Settings.default, {
      d: baseDesk,
      privacy: true,
      privacyInfo,
    }),
  );
  return text(markup);
}

function assertNoBannedWords(value) {
  for (const word of BANNED_WORDS) {
    const pattern = new RegExp(
      word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      "i",
    );
    assert.equal(
      pattern.test(value),
      false,
      `visible text must not contain "${word}": ${value}`,
    );
  }
}

test("Privacy page states real recording and transcript settings in plain words", () => {
  const both = privacyText({
    recordingSummary: {
      known: true,
      recordCalls: true,
      transcriptsEnabled: true,
      retentionDays: 14,
      noticeEnabled: true,
      canRecord: true,
    },
  });
  assert.match(both, /Calls are recorded and written out\./);
  assert.match(both, /Recordings are kept for 14 days, then deleted\./);
  assert.match(both, /Callers hear a notice before they are connected to staff\./);
  assert.match(both, /Notes are saved while you type\./);
  assert.match(both, /sensitive details/i);
  assert.match(both, /made-up data only/i);
  assert.match(both, /agreements/i);
  assert.doesNotMatch(both, /HIPAA|compliant|certified/i);
  assertNoBannedWords(both);

  const recordedOnly = privacyText({
    recordingSummary: {
      known: true,
      recordCalls: true,
      transcriptsEnabled: false,
      retentionDays: 30,
      noticeEnabled: false,
      canRecord: true,
    },
  });
  assert.match(recordedOnly, /Calls are recorded, but not written out\./);
  assert.doesNotMatch(recordedOnly, /recorded and written out/);
  assert.doesNotMatch(recordedOnly, /Callers hear a notice/);

  const off = privacyText({
    recordingSummary: {
      known: true,
      recordCalls: false,
      transcriptsEnabled: false,
      retentionDays: 30,
      noticeEnabled: false,
      canRecord: true,
    },
  });
  assert.match(off, /Calls are not recorded or written out\./);
  assertNoBannedWords(off);

  const notSetUp = privacyText({
    recordingSummary: {
      known: true,
      recordCalls: false,
      transcriptsEnabled: false,
      retentionDays: 30,
      noticeEnabled: false,
      canRecord: false,
    },
    supportContact: "Dana Support",
  });
  assert.match(
    notSetUp,
    /Recording isn't set up on this system yet\. Tell Dana Support\./,
  );
  assertNoBannedWords(notSetUp);

  const fallback = privacyText({
    recordingSummary: {
      known: true,
      recordCalls: false,
      transcriptsEnabled: false,
      retentionDays: 30,
      noticeEnabled: false,
      canRecord: false,
    },
  });
  assert.match(
    fallback,
    /Recording isn't set up on this system yet\. Tell the person who installed this system\./,
  );
});

test("Privacy page never says calls are not recorded when the settings cannot be checked", () => {
  const unknown = privacyText({
    recordingSummary: {
      known: false,
      recordCalls: false,
      transcriptsEnabled: false,
      retentionDays: 30,
      noticeEnabled: false,
      canRecord: false,
    },
    supportContact: "Dana Support",
  });
  assert.match(
    unknown,
    /Can't check the recording settings right now\. Calls may be recorded\./,
  );
  assert.equal(/Calls are not recorded/i.test(unknown), false);
  assertNoBannedWords(unknown);

  const loading = privacyText(undefined);
  assert.match(
    loading,
    /Can't check the recording settings right now\. Calls may be recorded\./,
  );
  assert.equal(/Calls are not recorded/i.test(loading), false);
});

test("Privacy page drops technical details from the screen and keeps them in docs/INSTALL.md", () => {
  const source = readFileSync(path.join(root, "components/workspace/Settings.jsx"), "utf8");
  const privacyStart = source.indexOf("if (privacy)");
  const privacyEnd = source.indexOf("if (!canManageSettings)");
  const privacy = source.slice(privacyStart, privacyEnd);
  for (const removed of [
    "Voice API Call Control",
    "Browser call audio",
    "Webhook signatures",
    "Staff phone credentials",
    "Audio path",
    "Compliance boundaries",
    "BAA coverage",
    "Application hosting",
    "Evaluation use",
    "Softphone relay",
    "Telnyx",
    "SIP",
    "signature",
  ]) {
    assert.equal(privacy.includes(removed), false, `${removed} is off the Privacy screen`);
  }
  const install = readFileSync(path.join(root, "docs/INSTALL.md"), "utf8");
  const details = install.slice(install.indexOf("## Privacy page details"));
  assert.ok(details.length > 100, "docs/INSTALL.md keeps the moved Privacy details");
  for (const kept of [
    "Call audio stays on your configured phone",
    "Calls ring and sound in the browser",
    "incoming-call ringer plays a local alert tone only",
    "The server checks signed events",
    "Configure the public key on the server before relying on webhook signatures",
    "Staff phones and SIP endpoints are managed outside this workspace",
    "Softphone relay",
    "A regular phone, or a SIP desk phone over TLS and SRTP",
    "The Telnyx BAA covers eligible Telnyx services, not this application, the computer, or the carrier hop to a normal phone number",
    "Compute hosting needs its own coverage before any workload carries protected health information",
    "Confirm service eligibility, agreements, hosting, endpoints and carrier boundaries before any use with protected health information",
  ]) {
    assert.ok(details.includes(kept), `moved Privacy detail kept: ${kept}`);
  }
});

test("privacy summary route reports real settings and treats failed reads as unknown", async () => {
  const { sql } = await import("../lib/db.mjs");
  const { privacySummary, recordingSummaryFrom, RECORDING_SUMMARY_UNKNOWN } = await import(
    "../lib/privacy.mjs"
  );
  const { GET: privacyGET } = await import("../app/api/privacy/route.js");
  const { GET: stateGET } = await import("../app/api/state/route.js");
  const { PAGE_VERSION_HEADER, pageVersion } = await import("../lib/page-version.mjs");
  const { signedInCookie } = await import("./helpers/person.mjs");
  const cookie = await signedInCookie({ username: "privacy.summary", role: "admin" });
  const authed = (url) =>
    new Request(url, {
      headers: {
        host: "127.0.0.1:3100",
        cookie,
        [PAGE_VERSION_HEADER]: pageVersion(),
      },
    });

  assert.equal(recordingSummaryFrom({ recordCalls: false }).known, true);
  assert.equal(RECORDING_SUMMARY_UNKNOWN.known, false);

  const failed = await privacySummary({
    read: async () => {
      throw new Error("database unavailable");
    },
    contact: "  Dana\n Support. ",
  });
  assert.deepEqual(failed.recordingSummary, { ...RECORDING_SUMMARY_UNKNOWN });
  assert.equal(failed.supportContact, "Dana Support");
  assert.equal("bucketConfigured" in failed.recordingSummary, false);

  await sql("delete from recording_settings");
  const previous = process.env.CC_SUPPORT_CONTACT;
  process.env.CC_SUPPORT_CONTACT = "  Dana\n Support. ";
  try {
    const defaultsResponse = await privacyGET(
      authed("http://127.0.0.1:3100/api/privacy"),
    );
    assert.equal(defaultsResponse.status, 200);
    const defaults = await defaultsResponse.json();
    assert.deepEqual(defaults.recordingSummary, {
      known: true,
      recordCalls: false,
      transcriptsEnabled: false,
      retentionDays: 30,
      noticeEnabled: false,
      canRecord: false,
    });
    assert.equal(defaults.supportContact, "Dana Support");

    await sql(
      `insert into recording_settings
         (id, record_calls, notice_enabled, transcripts_enabled, retention_days, updated_at, updated_by)
       values ('main', 1, 1, 1, 14, ?, 'admin')`,
      [new Date().toISOString()],
    );
    const saved = await (await privacyGET(
      authed("http://127.0.0.1:3100/api/privacy"),
    )).json();
    assert.equal(saved.recordingSummary.known, true);
    assert.equal(saved.recordingSummary.recordCalls, true);
    assert.equal(saved.recordingSummary.transcriptsEnabled, true);
    assert.equal(saved.recordingSummary.retentionDays, 14);
    assert.equal(saved.recordingSummary.noticeEnabled, true);
    assert.equal(saved.recordingSummary.canRecord, false);
    assert.equal("bucketConfigured" in saved.recordingSummary, false);

    const stateResponse = await stateGET(authed("http://127.0.0.1:3100/api/state"));
    assert.equal(stateResponse.status, 200);
    const stateBody = await stateResponse.json();
    assert.equal("supportContact" in stateBody, false);
    assert.equal("recordingSummary" in stateBody, false);

    await sql("drop table recording_settings");
    const unknown = await (await privacyGET(
      authed("http://127.0.0.1:3100/api/privacy"),
    )).json();
    assert.equal(unknown.recordingSummary.known, false);
    assert.notEqual(unknown.recordingSummary.recordCalls, true);
  } finally {
    if (previous === undefined) delete process.env.CC_SUPPORT_CONTACT;
    else process.env.CC_SUPPORT_CONTACT = previous;
  }

  delete process.env.CC_SUPPORT_CONTACT;
  const noContact = await (await privacyGET(
    authed("http://127.0.0.1:3100/api/privacy"),
  )).json();
  assert.equal(noContact.supportContact, null);
});
