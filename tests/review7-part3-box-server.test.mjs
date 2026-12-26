import test from "node:test";
import assert from "node:assert/strict";
import { readDialInput } from "../lib/phone.mjs";
import { destinationCheck } from "../lib/routing.mjs";
import { isNormalUsDigits } from "../lib/lines.mjs";

test("review 7 part 3: shared number box does not offer US numbers the server refuses", () => {
  const cases = [
    ["(411) 555-0123", "+14115550123", "N11 area"],
    ["(212) 976-0123", "+12129760123", "976 exchange"],
    ["(900) 555-0123", "+19005550123", "premium area"],
  ];
  for (const [text, number, label] of cases) {
    assert.equal(isNormalUsDigits(number.slice(2)), null, `${label}: callback server refuses`);
    const read = readDialInput(text, { live: false, intent: "callback", phoneOnly: true });
    assert.equal(
      read.kind,
      "wrong",
      `${label}: box shows ${read.kind} "${read.message}"`,
    );
  }
  assert.equal(destinationCheck("+19005550123", { mode: "demo" }).ok, false);
});
