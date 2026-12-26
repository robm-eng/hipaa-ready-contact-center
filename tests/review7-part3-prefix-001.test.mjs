import test from "node:test";
import assert from "node:assert/strict";
import { readDialInput } from "../lib/phone.mjs";

test("review 7 part 3: a number starting with the 001 international prefix reads as that country's number", () => {
  const read = readDialInput("001 44 20 7946 0018", { live: false });
  assert.equal(read.kind, "ready", read.message);
  assert.equal(read.number, "+442079460018");
});
