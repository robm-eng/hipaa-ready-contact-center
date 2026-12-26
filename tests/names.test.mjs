import test from "node:test";
import assert from "node:assert/strict";
import { firstName, startsSentence, THE_CALLER } from "../lib/names.mjs";

test("firstName: full name keeps its first word", () => {
  assert.equal(firstName("Jordan Alvarez"), "Jordan");
});

test("firstName: one word stays as it is", () => {
  assert.equal(firstName("Jordan"), "Jordan");
});

test("firstName: only a number is the caller", () => {
  assert.equal(firstName("+1 (415) 555-0181"), "the caller");
  assert.equal(firstName("4155550181"), "the caller");
});

test("firstName: nothing is the caller", () => {
  assert.equal(firstName(""), "the caller");
  assert.equal(firstName(null), "the caller");
  assert.equal(firstName(undefined), "the caller");
  assert.equal(firstName("   "), "the caller");
});

test("firstName: the Inbound caller placeholder is the caller", () => {
  assert.equal(firstName("Inbound caller"), THE_CALLER);
  assert.equal(firstName("Callback request"), THE_CALLER);
});

test("startsSentence capitalizes only the first letter", () => {
  assert.equal(startsSentence("the caller is on hold"), "The caller is on hold");
  assert.equal(startsSentence("Jordan is on hold"), "Jordan is on hold");
});
