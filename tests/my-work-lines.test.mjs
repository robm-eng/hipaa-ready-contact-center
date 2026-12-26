import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as model from "../components/workspace/model.mjs";
import { describeBar } from "../components/workspace/bar.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(path.join(root, rel), "utf8");

function idle(overrides = {}) {
  return describeBar({
    kind: "idle",
    d: {
      reason: "",
      live: true,
      agent: {
        id: "agt_maya",
        display_name: "Maya Chen",
        endpoint_value: "+13125550199",
      },
      softphoneOn: true,
      ...overrides,
    },
    page: "work",
  });
}

test("the browser-phone banner sentence comes from one place and says calls ring in the browser", () => {
  assert.equal(model.BROWSER_RING_SENTENCE, "Calls ring here in your browser.");
  assert.equal(idle().text, model.BROWSER_RING_SENTENCE);
  const phoneOff = idle({ softphoneOn: false });
  assert.equal(phoneOff.text, "Calls ring +1 (312) 555-0199");

  const deskPhoneOff = idle({
    softphoneOn: false,
    agent: { id: "agt_luis", display_name: "Luis Ortega", endpoint_value: "sip:luis@example.invalid" },
  });
  assert.equal(deskPhoneOff.text, "Calls ring your saved phone");
  assert.doesNotMatch(deskPhoneOff.text, /sip:/i);
  assert.match(read("components/workspace/Work.jsx"), /formatStaffPhoneDisplay/);
  assert.doesNotMatch(read("components/workspace/Work.jsx"), /fmt\(agent\?\.endpoint_value\)/);

  const files = [
    "components/workspace/Work.jsx",
    "components/workspace/bar.mjs",
    "components/workspace/model.mjs",
  ];
  const literal = /Calls ring here in your browser\./g;
  const hits = files.map((file) => (read(file).match(literal) ?? []).length);
  assert.equal(hits.reduce((sum, n) => sum + n, 0), 1, "the sentence is written once");
  // The My phone box shows only the phone state; the sentence lives in bar.mjs.
  assert.doesNotMatch(read("components/workspace/Work.jsx"), /BROWSER_RING_SENTENCE/);
  assert.match(read("components/workspace/bar.mjs"), /BROWSER_RING_SENTENCE/);
});

test("with the phone off the reason next to Start phone says to start your phone to make calls", () => {
  assert.equal(model.reasonText("Start phone"), "Start your phone to make calls.");
  assert.equal(idle({ reason: "Start phone" }).text, "Start your phone to make calls.");
});

test("the test run notice no longer shows a call count and only shows with settings:write", () => {
  const source = read("components/workspace/Workspace.jsx");
  assert.match(source, /Test calls are running until/);
  assert.match(source, /d\.state\.testRun\?\.active && allowed\("setupSave"\)/);
  assert.doesNotMatch(source, /AI voices are on both ends/);
  assert.doesNotMatch(source, /callsUsed/);
  assert.doesNotMatch(source, /calls\s+used/);
  assert.doesNotMatch(source, /of \{d\.state\.testRun\.maxCalls\}/);
});
