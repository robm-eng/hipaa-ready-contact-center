import test from "node:test";
import assert from "node:assert/strict";
import { destinationCheck } from "../lib/routing.mjs";
import {
  checkStaffPhoneKnown,
  staffPhoneError,
  STAFF_PHONE_MESSAGES,
} from "../lib/staff-phone.mjs";
import * as messages from "../lib/refusal-messages.mjs";
import { errorText } from "../components/transfers/events.mjs";

const AI = "This is one of our AI test numbers. It can only be called while test mode is on.";
const BANNED = [
  /fixture/i,
  /live mode/i,
  /destination/i,
  /E\.164/i,
  /sip: URI/i,
  /endpoint/i,
  /agent leg/i,
];

test("plain refusals: the two AI test numbers share the exact sentence and keep their codes", () => {
  for (const number of ["+12028675302", "+12028675303"]) {
    const check = destinationCheck(number, { mode: "live", testNumbers: [] });
    assert.equal(check.ok, false);
    assert.equal(check.code, "DESTINATION_BLOCKED");
    assert.equal(check.message, AI);
    const staff = checkStaffPhoneKnown(number, { mode: "live" });
    assert.equal(staff.ok, false);
    assert.equal(staff.message, AI);
  }
  assert.equal(
    checkStaffPhoneKnown("+12028675302", { mode: "demo" }).code,
    "STAFF_PHONE_AI_ASSISTANT",
  );
  assert.equal(
    checkStaffPhoneKnown("+12028675303", { mode: "live" }).code,
    "STAFF_PHONE_TEST_DESK",
  );
  assert.equal(
    checkStaffPhoneKnown("+12028675303", { mode: "demo" }).ok,
    true,
  );
});

test("plain refusals: the other app number and 555 numbers get their own plain words", () => {
  const other = destinationCheck("+12028675304", { mode: "live", testNumbers: [] });
  assert.equal(other.ok, false);
  assert.equal(other.code, "DESTINATION_BLOCKED");
  assert.match(other.message, /another app/);
  assert.match(other.message, /can't be called from here/);
  assert.notEqual(other.message, AI);

  const sample = destinationCheck("+13125550199", { mode: "live", testNumbers: [] });
  assert.equal(sample.code, "DESTINATION_SAMPLE");
  assert.match(sample.message, /made-up sample number/);

  const staffSample = checkStaffPhoneKnown("+12025550100", { mode: "live" });
  assert.equal(staffSample.code, "STAFF_PHONE_SAMPLE");
  assert.match(staffSample.message, /made-up sample number/);
});

test("plain refusals: the transfer panel uses the same plain phone number words", () => {
  assert.equal(errorText("invalid_number"), messages.PHONE_NUMBER_INVALID_MESSAGE);
  assert.equal(errorText("DESTINATION_INVALID"), messages.PHONE_NUMBER_INVALID_MESSAGE);
  assert.equal(errorText("DESTINATION_SAMPLE"), messages.SAMPLE_555_MESSAGE);
  assert.equal(errorText("DESTINATION_PREMIUM"), messages.PREMIUM_NUMBER_MESSAGE);
  assert.equal(errorText("DESTINATION_BLOCKED"), messages.OTHER_APP_NUMBER_MESSAGE);
  assert.equal(errorText("DESTINATION_AI_TEST"), messages.AI_TEST_NUMBER_MESSAGE);
  assert.equal(errorText("DESTINATION_NOT_ALLOWLISTED"), messages.NOT_ALLOWLISTED_MESSAGE);
  assert.equal(errorText("DESTINATION_REQUIRED"), messages.DESTINATION_REQUIRED_MESSAGE);
});

test("plain refusals: every transfer panel refusal comes from refusal-messages", () => {
  assert.equal(errorText("stale"), messages.TRANSFER_STEP_CHANGED_MESSAGE);
  assert.equal(errorText("not_owner"), messages.TRANSFER_NOT_OWNER_MESSAGE);
  assert.equal(errorText("not_free"), messages.TRANSFER_IN_PROGRESS_MESSAGE);
  assert.equal(errorText("not_ready"), messages.TRANSFER_NOT_READY_MESSAGE);
  assert.equal(errorText("agent_busy"), messages.TRANSFER_PERSON_BUSY_MESSAGE);
  assert.equal(errorText("not_connected"), messages.TRANSFER_NOT_CONNECTED_MESSAGE);
  assert.equal(errorText("not_ended"), messages.TRANSFER_NOT_ENDED_MESSAGE);
  assert.equal(errorText("unknown_action"), messages.TRANSFER_ACTION_UNAVAILABLE_MESSAGE);
  assert.equal(errorText("transfers_off"), messages.TRANSFERS_OFF_MESSAGE);
  assert.equal(errorText("anything_else"), messages.TRANSFER_FAILED_MESSAGE);
});

test("plain refusals: no jargon or banned words in any refusal text", () => {
  const all = [
    ...Object.values(messages),
    ...Object.values(STAFF_PHONE_MESSAGES),
    destinationCheck("", { mode: "live" }).message,
    destinationCheck("sip:bad", { mode: "live" }).message,
    destinationCheck("5551234", { mode: "live" }).message,
    destinationCheck("+19005550100", { mode: "live" }).message,
    destinationCheck("+13125550199", { mode: "live" }).message,
    destinationCheck("+12028675302", { mode: "live", testNumbers: [] }).message,
    destinationCheck("+12028675304", { mode: "live", testNumbers: [] }).message,
    staffPhoneError("STAFF_PHONE_AI_ASSISTANT").message,
    staffPhoneError("STAFF_PHONE_TEST_DESK").message,
    staffPhoneError("STAFF_PHONE_SAMPLE").message,
    staffPhoneError("STAFF_PHONE_LOOKUP_FAILED").message,
    staffPhoneError("UNKNOWN_CODE").message,
  ];
  for (const text of all) {
    assert.equal(typeof text, "string");
    assert.ok(text.length > 0);
    for (const banned of BANNED) {
      assert.equal(banned.test(text), false, `banned word ${banned} in: ${text}`);
    }
    const sentenceEnds = text.match(/[.!?](?=\s|$)/g) ?? [];
    assert.ok(sentenceEnds.length <= 2, `more than two sentences: ${text}`);
  }
});
