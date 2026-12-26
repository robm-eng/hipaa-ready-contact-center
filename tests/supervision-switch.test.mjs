// The supervisor listening feature switch sits with the other runtime
// switches: off by default, on only for the exact value 1.
import test from "node:test";
import assert from "node:assert/strict";
import {
  SUPERVISION_ENV,
  supervisionEnabled,
  featureSwitches,
  FEATURE_SWITCHES,
  switchesPresent,
  switchDifferences,
} from "../lib/access.mjs";

test("CC_SUPERVISION is off by default and only the exact value 1 turns it on", () => {
  assert.equal(SUPERVISION_ENV, "CC_SUPERVISION");
  for (const env of [
    {},
    { CC_SUPERVISION: "0" },
    { CC_SUPERVISION: "" },
    { CC_SUPERVISION: "true" },
    { CC_SUPERVISION: "yes" },
  ]) {
    assert.equal(supervisionEnabled(env), false);
  }
  assert.equal(supervisionEnabled({ CC_SUPERVISION: "1" }), true);
  assert.equal(supervisionEnabled({ CC_SUPERVISION: " 1 " }), true);
});

test("the supervision switch is listed with the other runtime switches", () => {
  const row = FEATURE_SWITCHES.find((item) => item.key === "supervision");
  assert.ok(row, "supervision is in FEATURE_SWITCHES");
  assert.equal(row.env, "CC_SUPERVISION");
  const off = featureSwitches({});
  const on = featureSwitches({ CC_SUPERVISION: "1" });
  assert.equal(off.supervision, false);
  assert.equal(on.supervision, true);
  assert.equal(switchesPresent(off), true);
  assert.deepEqual(
    switchDifferences(off, on).map((diff) => diff.key),
    ["supervision"],
  );
});
