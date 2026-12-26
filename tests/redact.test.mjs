import test from "node:test";
import assert from "node:assert/strict";
import { redactValue, redactText } from "../lib/redact.mjs";
import { auditStatement } from "../lib/auth.mjs";
import { logger } from "../lib/logger.mjs";

test("redacts phone numbers, SIP URIs, names, and notes from structured logs", () => {
  const redacted = redactValue({
    caller_label: "Jordan Alvarez",
    from: "+14155550181",
    notes: "Discuss wound care",
    nested: { sip: "Call sip:maya@example.invalid now" },
    eventId: "evt_123",
  });
  const serialized = JSON.stringify(redacted);
  assert.equal(serialized.includes("Jordan Alvarez"), false);
  assert.equal(serialized.includes("+14155550181"), false);
  assert.equal(serialized.includes("wound care"), false);
  assert.equal(serialized.includes("sip:maya@example.invalid"), false);
  assert.equal(redacted.eventId, "evt_123");
  assert.match(redactText("Reach +1 415 555 0181 today"), /\[redacted-phone\]/);
});

test("ids with long digit runs stay whole while phone numbers are still redacted", () => {
  const callId = "call_393d1958-851d-4633-80ac-f65999394969";
  const callbackId = "cb_staff_1797969559413";
  assert.equal(redactText(callId), callId);
  assert.equal(redactText(callbackId), callbackId);
  assert.equal(redactText("Call 415-555-0181 now"), "Call [redacted-phone] now");
  assert.equal(redactText("(415) 555-0181"), "[redacted-phone]");
  assert.equal(redactText("4155550181"), "[redacted-phone]");
  assert.equal(redactText("tel:+14155550181"), "tel:[redacted-phone]");
  const statement = auditStatement({
    action: "call.start",
    resource: callId,
    detail: "Call 415-555-0181",
  });
  assert.equal(statement.params[3], callId);
  assert.equal(statement.params[4], "Call [redacted-phone]");
});

test("logger output does not contain raw PHI samples", () => {
  const entry = logger.info("screen_pop", {
    caller_label: "Riley Nguyen",
    caller_number: "+14155550182",
    wrap_notes: "Referral packet incomplete",
  });
  const serialized = JSON.stringify(entry);
  assert.equal(serialized.includes("Riley Nguyen"), false);
  assert.equal(serialized.includes("+14155550182"), false);
  assert.equal(serialized.includes("Referral packet incomplete"), false);
});
