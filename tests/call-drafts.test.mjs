import test from "node:test";
import assert from "node:assert/strict";
import { listAudit } from "../lib/auth.mjs";
import { signedInUser } from "./helpers/person.mjs";
import { sql } from "../lib/db.mjs";
import {
  ensureRuntime,
  getEngine,
  listCallDrafts,
  mutate,
  resetRuntimeForTests,
  runRetention,
} from "./helpers/center-harness.mjs";
import { ensureApp } from "../lib/center/app.mjs";
import { POST as draftPOST } from "../app/api/calls/[id]/draft/route.js";
import { POST as callPOST } from "../app/api/calls/[id]/route.js";
import { GET as stateGET } from "../app/api/state/route.js";
import { PAGE_VERSION_HEADER, pageVersion } from "../lib/page-version.mjs";
import { offerWaiting } from "./helpers/offer.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(fn, timeoutMs = 4000) {
  const start = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await sleep(25);
  }
}

function req(url, { method = "GET", token, body } = {}) {
  const headers = {
    host: "127.0.0.1:3100",
    "content-type": "application/json",
    [PAGE_VERSION_HEADER]: pageVersion(),
  };
  if (token) headers.cookie = token;
  return new Request(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function makeUser({ username, role, agentId = null }) {
  const signed = await signedInUser({ username, displayName: username, role, staffId: agentId });
  return { user: signed.user ?? signed.person, token: signed.cookie };
}

test("call note drafts save on the server per agent, hide across agents, and clear on dispose", async () => {
  await resetRuntimeForTests();
  try {
    await ensureRuntime();
    const admin = await makeUser({ username: "draft.admin", role: "admin" });
    const maya = await makeUser({ username: "draft.maya", role: "agent", agentId: "agt_maya" });
    const luis = await makeUser({ username: "draft.luis", role: "agent", agentId: "agt_luis" });
    const call = (
      await mutate((engine) =>
        engine.enqueueInbound({
          queue_id: "q_intake",
          caller_label: "Jordan Alvarez",
          caller_number: "+14155550181",
        }),
      )
    ).call;
    await mutate((engine) => offerWaiting(engine));
    const url = `http://127.0.0.1:3100/api/calls/${call.id}/draft`;
    const params = { params: Promise.resolve({ id: call.id }) };

    const saved = await draftPOST(
      req(url, {
        method: "POST",
        token: maya.token,
        body: { notes: "Call back after 3", outcome: "Follow-up needed" },
      }),
      params,
    );
    assert.equal(saved.status, 200);
    const savedBody = await saved.json();
    assert.equal(savedBody.draft.notes, "Call back after 3");
    assert.equal(savedBody.draft.outcome, "Follow-up needed");
    assert.equal(savedBody.draft.agent_id, "agt_maya");

    const rows = await sql("select value from center_records where key = $1", [
      `draft:${call.id}:agt_maya`,
    ]);
    assert.equal(rows.length, 1);
    const storedDraft = JSON.parse(rows[0].value);
    assert.equal(storedDraft.agent_id, "agt_maya");
    assert.equal(storedDraft.notes, "Call back after 3");

    // State route includes the viewer's own draft only.
    const mayaState = await (await stateGET(req("http://127.0.0.1:3100/api/state", { token: maya.token }))).json();
    assert.equal(mayaState.drafts.length, 1);
    assert.equal(mayaState.drafts[0].notes, "Call back after 3");
    const luisState = await (await stateGET(req("http://127.0.0.1:3100/api/state", { token: luis.token }))).json();
    assert.equal(luisState.drafts.length, 0);
    const adminState = await (await stateGET(req("http://127.0.0.1:3100/api/state", { token: admin.token }))).json();
    assert.equal(adminState.drafts.length, 1);

    // Another agent cannot draft notes on Maya's offered call.
    const forbidden = await draftPOST(
      req(url, { method: "POST", token: luis.token, body: { notes: "Not mine" } }),
      params,
    );
    assert.equal(forbidden.status, 403);

    // Clearing both fields removes the draft.
    const cleared = await draftPOST(
      req(url, { method: "POST", token: maya.token, body: { notes: "", outcome: null } }),
      params,
    );
    assert.equal(cleared.status, 200);
    assert.equal((await cleared.json()).draft, null);
    assert.equal((await listCallDrafts()).some((draft) => draft.call_id === call.id), false);

    // Save again, then dispose through the real call route; draft is removed.
    await draftPOST(
      req(url, { method: "POST", token: maya.token, body: { notes: "Wrap draft", outcome: "Resolved" } }),
      params,
    );
    await mutate((engine) => engine.answerQueued("agt_maya", call.id));
    await mutate((engine) => engine.attachControlId(call.id, "agent", "cc-draft-1"));
    await mutate((engine) => engine.onAgentAnswered(call.id, "cc-draft-1"));
    await mutate((engine) => engine.onBridged(call.id));
    const callUrl = `http://127.0.0.1:3100/api/calls/${call.id}`;
    const hungUp = await callPOST(
      req(callUrl, { method: "POST", token: maya.token, body: { action: "hangup" } }),
      params,
    );
    assert.equal(hungUp.status, 200);
    const disposed = await callPOST(
      req(callUrl, {
        method: "POST",
        token: maya.token,
        body: { action: "dispose", disposition: "Resolved", notes: "Final note" },
      }),
      params,
    );
    assert.equal(disposed.status, 200);
    // Dispose clears the draft in the same saved Center turn.
    assert.equal((await listCallDrafts()).some((draft) => draft.call_id === call.id), false);

    const afterDispose = await draftPOST(
      req(url, { method: "POST", token: maya.token, body: { notes: "Too late" } }),
      params,
    );
    assert.equal(afterDispose.status, 409);
    assert.equal((await afterDispose.json()).code, "CALL_DISPOSED");

    // Audit records the draft action but never the note text.
    const audit = await listAudit();
    assert.ok(audit.some((entry) => entry.action === "call.draft_saved"));
    for (const entry of audit) {
      assert.doesNotMatch(String(entry.detail ?? ""), /Call back after 3|Wrap draft|Too late/);
    }

    // Retention purges stale drafts.
    const fresh = (
      await mutate((engine) =>
        engine.enqueueInbound({
          queue_id: "q_intake",
          caller_label: "Second Caller",
          caller_number: "+14155550182",
        }),
      )
    ).call;
    await draftPOST(
      req(`http://127.0.0.1:3100/api/calls/${fresh.id}/draft`, {
        method: "POST",
        token: maya.token,
        body: { notes: "Old draft" },
      }),
      { params: Promise.resolve({ id: fresh.id }) },
    );
    await runRetention(Date.now() + 60 * 86400000);
    assert.equal((await listCallDrafts()).some((draft) => draft.call_id === fresh.id), false);
  } finally {
    await resetRuntimeForTests();
  }
});

test("a failed draft save replies with an error and never says saved or updates the saved draft", async () => {
  await resetRuntimeForTests();
  try {
    await ensureRuntime();
    const maya = await makeUser({ username: "draft.fail", role: "agent", agentId: "agt_maya" });
    const call = (
      await mutate((engine) =>
        engine.enqueueInbound({
          queue_id: "q_intake",
          caller_label: "Draft Failure Caller",
          caller_number: "+14155550185",
        }),
      )
    ).call;
    await mutate((engine) => offerWaiting(engine));
    const url = `http://127.0.0.1:3100/api/calls/${call.id}/draft`;
    const params = { params: Promise.resolve({ id: call.id }) };
    const saved = await draftPOST(
      req(url, { method: "POST", token: maya.token, body: { notes: "First saved note" } }),
      params,
    );
    assert.equal(saved.status, 200);
    const savedBefore = await listCallDrafts();

    const app = await ensureApp();
    const originalPress = app.press;
    app.press = async () => {
      throw Object.assign(new Error("center store unavailable"), {
        status: 503,
        code: "CENTER_STORE_UNAVAILABLE",
      });
    };
    let failed;
    try {
      failed = await draftPOST(
        req(url, { method: "POST", token: maya.token, body: { notes: "Never saved note" } }),
        params,
      );
    } finally {
      app.press = originalPress;
    }
    assert.equal(failed.status, 503);
    const failedBody = await failed.json();
    assert.equal(failedBody.error, "center store unavailable");
    assert.equal(failedBody.draft, undefined);
    assert.deepEqual(await listCallDrafts(), savedBefore);
    assert.equal(
      (await sql("select value from center_records where key = $1", [
        `draft:${call.id}:agt_maya`,
      ])).length,
      1,
    );
    const auditAfterFailure = (await listAudit()).filter(
      (entry) => entry.action === "call.draft_saved",
    );
    assert.equal(auditAfterFailure.length, 1, "failed save wrote no audit row");

    // A later save works and replaces the draft.
    const retry = await draftPOST(
      req(url, { method: "POST", token: maya.token, body: { notes: "Saved on retry" } }),
      params,
    );
    assert.equal(retry.status, 200);
    assert.equal((await retry.json()).draft.notes, "Saved on retry");
    assert.equal((await listCallDrafts()).find((d) => d.call_id === call.id).notes, "Saved on retry");
  } finally {
    await resetRuntimeForTests();
  }
});

test("draft route rejects unauthenticated requests before touching call state", async () => {
  const previous = process.env.CC_OPERATOR_PASSWORD;
  await resetRuntimeForTests();
  try {
    await ensureRuntime();
    const call = (
      await mutate((engine) =>
        engine.enqueueInbound({
          queue_id: "q_intake",
          caller_label: "Unauthenticated Caller",
          caller_number: "+14155550183",
        }),
      )
    ).call;
    process.env.CC_OPERATOR_PASSWORD = "draft-operator-password-1";
    const url = `http://127.0.0.1:3100/api/calls/${call.id}/draft`;
    const denied = await draftPOST(
      req(url, { method: "POST", body: { notes: "Should not save" } }),
      { params: Promise.resolve({ id: call.id }) },
    );
    assert.equal(denied.status, 401);
    assert.equal((await listCallDrafts()).some((draft) => draft.call_id === call.id), false);
  } finally {
    if (previous === undefined) delete process.env.CC_OPERATOR_PASSWORD;
    else process.env.CC_OPERATOR_PASSWORD = previous;
    await resetRuntimeForTests();
  }
});

test("retention removes call note drafts when call details are redacted", async () => {
  await resetRuntimeForTests();
  try {
    await ensureRuntime();
    const maya = await makeUser({ username: "draft.retention", role: "agent", agentId: "agt_maya" });
    const call = (
      await mutate((engine) =>
        engine.enqueueInbound({
          queue_id: "q_intake",
          caller_label: "Old Draft Caller",
          caller_number: "+14155550184",
        }),
      )
    ).call;
    await mutate((engine) => offerWaiting(engine));
    const url = `http://127.0.0.1:3100/api/calls/${call.id}/draft`;
    const saved = await draftPOST(
      req(url, { method: "POST", token: maya.token, body: { notes: "Private draft note" } }),
      { params: Promise.resolve({ id: call.id }) },
    );
    assert.equal(saved.status, 200);
    await mutate((engine) => engine.answerQueued("agt_maya", call.id));
    await mutate((engine) => engine.onAgentAnswered(call.id, "cc-draft-old"));
    await mutate((engine) => engine.onBridged(call.id));
    await mutate((engine) => {
      const row = engine.callById(call.id);
      const old = new Date(Date.now() - 10 * 86400000).toISOString();
      const changed = engine.hangup(call.id);
      row.ended_at = old;
      row.updated_at = old;
      return changed;
    });
    const result = await runRetention(Date.now());
    assert.equal(result.redacted_calls >= 1, true);
    assert.equal((await listCallDrafts()).some((draft) => draft.call_id === call.id), false);
    const kept = getEngine().callById(call.id);
    assert.ok(kept);
    assert.equal(kept.caller_number, "[redacted]");
  } finally {
    await resetRuntimeForTests();
  }
});
