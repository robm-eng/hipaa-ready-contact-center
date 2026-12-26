import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { listenLocalCenter } from "../lib/center/edge/local.mjs";
import { createRemoteApp } from "../lib/center/edge/remote.mjs";
import { seedCallRecords } from "../lib/center/calls.mjs";
import { QUESTIONS } from "../lib/center/questions.mjs";
import { SMALL_QUESTIONS, isSmallQuestion } from "../lib/center/small-questions.mjs";

process.env.CC_PERSON_LOGIN = "0";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const SECRET = "test-join-page-questions-secret";
const FEATURE_PAGE_QUESTIONS = [
  "callWithLegs",
  "endedCallFacts",
  "lineStaff",
  "menus",
  "personNames",
  "roles",
  "state",
];

function appFiles() {
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const full = path.join(dir, entry);
      const info = statSync(full);
      if (info.isDirectory()) walk(full);
      else if (/\.(mjs|js|jsx)$/.test(entry)) files.push(full);
    }
  };
  walk(path.join(REPO, "app"));
  return files;
}

test("2a static: feature page questions are view questions, never small actor asks", () => {
  for (const name of FEATURE_PAGE_QUESTIONS) {
    assert.equal(typeof QUESTIONS[name], "function", `${name} is answered by QUESTIONS`);
    assert.equal(isSmallQuestion(name), false, `${name} runs on the site copy, not as a small ask`);
  }
  const small = new Set(SMALL_QUESTIONS);
  const pageAsks = [];
  for (const file of appFiles()) {
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(/\.ask\(\s*["'`]([^"'`]+)["'`]/g)) {
      pageAsks.push({ name: match[1], file: path.relative(REPO, file) });
    }
  }
  assert.ok(pageAsks.length > 0, "page routes ask named questions");
  for (const { name, file } of pageAsks) {
    assert.equal(typeof QUESTIONS[name], "function", `${file} asks unknown question ${name}`);
    assert.equal(small.has(name), false, `${file} asks small question ${name} from a page route`);
  }
});

test("2a runtime: feature page questions are answered from the site copy, never POST /ask", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cc-join-page-questions-"));
  const file = path.join(dir, "center.json");
  const local = await listenLocalCenter({ file, secret: SECRET });
  t.after(async () => {
    await local.stop();
    await rm(dir, { recursive: true, force: true });
  });
  const fetchImpl = async (url, init = {}) => {
    paths.push(new URL(String(url)).pathname);
    return fetch(url, init);
  };
  const paths = [];
  const site = createRemoteApp({ url: local.url, secret: SECRET, fetchImpl });
  const records = seedCallRecords({ mode: "demo", softphone: false, autoRing: false });
  records["history:c_done"] = {
    id: "c_done",
    finishedAt: 90_000,
    call: {
      id: "c_done",
      state: "ended",
      direction: "inbound",
      queue_id: "q_intake",
      agent_id: "agt_maya",
      caller_number: "+14155550181",
      caller_label: "Jordan Alvarez",
      created_at: "2026-01-01T00:00:00.000Z",
      ended_at: "2026-01-01T00:01:00.000Z",
      disposition: "Resolved",
    },
    legs: [],
  };
  await site.submit({ id: "evt-seed-join", type: "app.bootstrap", records });
  const admin = { role: "admin" };
  const state = await site.ask("state", { viewer: admin, light: true });
  assert.ok(Array.isArray(state.snapshot.calls));
  const facts = await site.ask("endedCallFacts");
  assert.equal(facts.facts.length, 1);
  const withLegs = await site.ask("callWithLegs", { callId: "c_done" });
  assert.equal(withLegs.call.id, "c_done");
  const menus = await site.ask("menus", { viewer: admin });
  assert.equal(typeof menus.canEdit, "boolean");
  const lines = await site.ask("lineStaff", { viewer: admin, questionAction: "lines:manage" });
  assert.ok(Array.isArray(lines.lines));
  const names = await site.ask("personNames", { viewer: admin, ids: [] });
  assert.ok(Array.isArray(names));
  const roles = await site.ask("roles", {
    viewer: admin,
    questionAction: "roles:manage",
    withPeople: true,
  });
  assert.ok(Array.isArray(roles.roles));
  assert.equal(paths.includes("/ask"), false, "site never asks the Center for a page view");
  assert.ok(
    paths.every((value) => value === "/changes" || value === "/submit"),
    `site used only its sync and save doors: ${paths.join(",")}`,
  );
});
