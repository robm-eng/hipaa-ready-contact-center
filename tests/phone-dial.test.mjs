import test from "node:test";
import assert from "node:assert/strict";
import { readDialInput } from "../lib/phone.mjs";
import { valid } from "../components/workspace/model.mjs";
import { SAMPLE_555_MESSAGE } from "../lib/refusal-messages.mjs";

const US = "+12125550123";
const US_DISPLAY = "+1 (212) 555-0123";
const US_READY = `Will call ${US_DISPLAY}`;
const FOREIGN = "+442079460018";
const FOREIGN_READY = `Will call ${FOREIGN}, outside the US and Canada`;
const EMPTY_HELP =
  "Type a 10-digit US or Canada number. For other countries, start with + and the country code.";

const usInputs = [
  "2125550123",
  "(212) 555-0123",
  "212.555.0123",
  "212-555-0123",
  "1 212 555 0123",
  "+1 212 555 0123",
  "+1 (212) 555-0123",
  "tel:+12125550123",
  "  (212)\t555\u00a00123  ",
  "\u200e+1 212 555 0123\u200f",
  "\u202a(212)\u202c 555\u20130123",
  "\u2066+1 (212) 555-0123\u2069",
  "(212)\u2013\u00a0555\u2014\u00a00123",
  "tel:+1 (212) 555-0123",
];

const foreignInputs = [
  "+44 20 7946 0018",
  "011 44 20 7946 0018",
  "00 44 20 7946 0018",
  "+44 (0)20 7946 0018",
  "+44 (0) 20 7946 0018",
  "011\u00a044 (0) 20 7946 0018",
];

test("readDialInput empty state explains both US and other-country entry", () => {
  for (const text of ["", "   ", "\u200e", "\u00a0\t"]) {
    const result = readDialInput(text, { live: false });
    assert.equal(result.kind, "empty", JSON.stringify(text));
    assert.equal(result.number, "", JSON.stringify(text));
    assert.equal(result.message, EMPTY_HELP, JSON.stringify(text));
    assert.equal(result.prefix, true, JSON.stringify(text));
  }
});

test("readDialInput reads every US and Canada spelling as the same number", () => {
  for (const text of usInputs) {
    const result = readDialInput(text, { live: false });
    assert.equal(result.kind, "ready", JSON.stringify(text));
    assert.equal(result.number, US, JSON.stringify(text));
    assert.equal(result.message, US_READY, JSON.stringify(text));
    assert.equal(result.suggest ?? null, null, JSON.stringify(text));
  }
  assert.equal(readDialInput("2125550123", { live: false }).prefix, true);
  assert.equal(readDialInput("1 212 555 0123", { live: false }).prefix, true);
  assert.equal(readDialInput("+1 212 555 0123", { live: false }).prefix, false);
  assert.equal(readDialInput("tel:+12125550123", { live: false }).prefix, false);
});

test("readDialInput reads every foreign spelling as the same number", () => {
  for (const text of foreignInputs) {
    const result = readDialInput(text, { live: false });
    assert.equal(result.kind, "ready", JSON.stringify(text));
    assert.equal(result.number, FOREIGN, JSON.stringify(text));
    assert.equal(result.message, FOREIGN_READY, JSON.stringify(text));
    assert.equal(result.prefix, false, JSON.stringify(text));
  }
  const live = readDialInput("+44 20 7946 0018", { live: true });
  assert.equal(live.kind, "ready");
  assert.equal(live.number, FOREIGN);
  assert.equal(live.message, FOREIGN_READY);
});

test("readDialInput counts US digits while typing and turns red only after Enter or blur", () => {
  const partial = readDialInput("212555", { live: false });
  assert.equal(partial.kind, "partial");
  assert.equal(partial.number, "");
  assert.equal(partial.message, "6 of 10 digits");
  assert.equal(partial.prefix, true);

  const untouched = readDialInput("212555", { live: false });
  assert.equal(untouched.kind, "partial");

  const touched = readDialInput("212555", { live: false, touched: true });
  assert.equal(touched.kind, "wrong");
  assert.equal(touched.number, "");
  assert.match(touched.message, /too short/i);
  assert.match(touched.message, /10 digits/i);

  const foreignPartial = readDialInput("+44 20", { live: false });
  assert.equal(foreignPartial.kind, "partial");
  assert.equal(foreignPartial.number, "");
  assert.equal(foreignPartial.prefix, false);
  assert.match(foreignPartial.message, /4 digits/);

  const foreignTouched = readDialInput("+44 20", { live: false, touched: true });
  assert.equal(foreignTouched.kind, "wrong");
  assert.match(foreignTouched.message, /too short/i);
  assert.match(foreignTouched.message, /8 digits/i);
});

test("readDialInput explains each wrong number in plain words with a next step", () => {
  const cases = [
    ["21255501234", /too many digits/i, "too many US digits"],
    ["212555012345", /too many digits/i, "far too many US digits"],
    ["+1 212 555 0123 4", /too many digits/i, "too many digits after +1"],
    ["(012) 555-0123", /area code/i, "area code starts with 0"],
    ["(112) 555-0123", /area code/i, "area code starts with 1"],
    ["(212) 055-0123", /next three digits|area code/i, "exchange starts with 0"],
    ["(212) 155-0123", /next three digits|area code/i, "exchange starts with 1"],
    ["+1 (012) 555-0123", /area code/i, "+1 area code starts with 0"],
    ["+1 (212) 155-0123", /next three digits|area code/i, "+1 exchange starts with 1"],
    ["+44 20 7946 0018 1234", /too many digits|15 digits/i, "foreign over 15"],
    ["+44 (0)20 7946 0018 1234", /too many digits|15 digits/i, "foreign over 15 with (0)"],
    ["+0123456789", /country code/i, "country code starts with 0"],
  ];
  for (const [text, pattern, label] of cases) {
    const result = readDialInput(text, { live: false });
    assert.equal(result.kind, "wrong", label);
    assert.equal(result.number, "", label);
    assert.match(result.message, pattern, label + ": " + result.message);
  }
  const under = readDialInput("+44 20 794", { live: false, touched: true });
  assert.equal(under.kind, "wrong");
  assert.match(under.message, /too short/i);
  assert.match(under.message, /8 digits/i);
  const over = readDialInput("+44 20 7946 0018 1234", { live: false });
  assert.equal(over.kind, "wrong");
  assert.match(over.message, /too many digits/i);
});

test("a leading 1 without + is always the country code and counts the ten digits after it", () => {
  const one = readDialInput("1", { live: false });
  assert.equal(one.kind, "partial");
  assert.equal(one.message, "0 of 10 digits");
  assert.equal(one.prefix, true);

  const half = readDialInput("1212555012", { live: false });
  assert.equal(half.kind, "partial");
  assert.equal(half.message, "9 of 10 digits");
  assert.equal(half.prefix, true);

  const full = readDialInput("12125550123", { live: false });
  assert.equal(full.kind, "ready");
  assert.equal(full.number, US);
  assert.equal(full.message, US_READY);

  const badAfter = readDialInput("1 012 555 0123", { live: false });
  assert.equal(badAfter.kind, "wrong");
  assert.match(badAfter.message, /area code/i);

  const touchedOne = readDialInput("1", { live: false, touched: true });
  assert.equal(touchedOne.kind, "wrong");
  assert.match(touchedOne.message, /too short/i);
});

test("bad area and next-three digits show as soon as they are certain, with or without +", () => {
  for (const text of [
    "212 1",
    "212-15",
    "(212) 0",
    "+1 212 1",
    "+1 (212) 0",
    "212155",
    "+1 212 155",
  ]) {
    const result = readDialInput(text, { live: false });
    assert.equal(result.kind, "wrong", text + ": " + result.message);
    assert.match(result.message, /area code|next three digits/i, text);
  }
  for (const text of ["0", "1", "+1", "212"]) {
    const result = readDialInput(text, { live: false });
    assert.equal(result.kind, "partial", text + ": " + result.message);
  }
  const zero = readDialInput("0", { live: false });
  assert.equal(zero.kind, "partial");
  assert.equal(zero.message, "1 of 10 digits");
  const zeroOne = readDialInput("01", { live: false });
  assert.equal(zeroOne.kind, "partial");
  assert.equal(zeroOne.message, "2 of 10 digits");
  for (const text of ["012", "(012)", "010"]) {
    const result = readDialInput(text, { live: false });
    assert.equal(result.kind, "wrong", text);
    assert.match(result.message, /area code/i, text);
  }
  const plusZero = readDialInput("+1 0", { live: false });
  assert.equal(plusZero.kind, "wrong");
  assert.match(plusZero.message, /area code/i);
});

test("text with letters is a name until it holds three or more digits, or matches a contact", () => {
  for (const text of ["3M Supply", "Clinic 2", "Room 7", "abc"]) {
    const result = readDialInput(text, { live: false });
    assert.equal(result.kind, "name", text);
    assert.equal(result.number, "", text);
    assert.equal(result.prefix, false, text);
  }
  for (const text of ["1-800-FLOWERS", "Clinic 2024", "Suite 123"]) {
    const result = readDialInput(text, { live: false });
    assert.equal(result.kind, "wrong", text);
    assert.match(result.message, /digits/i, text);
    assert.equal(result.prefix, false, text);
  }
  const matched = readDialInput("Clinic 2024", {
    live: false,
    contactMatch: true,
  });
  assert.equal(matched.kind, "name");
  assert.equal(matched.number, "");
  assert.equal(matched.prefix, false);
});

test("too many digits after + never tells staff to start with +", () => {
  const plus = readDialInput("+1234567890123456", { live: false });
  assert.equal(plus.kind, "wrong");
  assert.match(plus.message, /too many digits/i);
  assert.doesNotMatch(plus.message, /start with \+/i);
  const plain = readDialInput("21255501234", { live: false });
  assert.equal(plain.kind, "wrong");
  assert.match(plain.message, /start with \+/i);
});

test("readDialInput suggests +1 for ten NANP-looking digits after + and still allows the typed number", () => {
  const result = readDialInput("+2125550123", { live: false });
  assert.equal(result.kind, "ready");
  assert.equal(result.number, "+2125550123");
  assert.match(result.message, /Will call \+2125550123, outside the US and Canada/);
  assert.match(result.message, /Did you mean \+1 \(212\) 555-0123\?/);
  assert.deepEqual(result.suggest, {
    number: US,
    fill: US_DISPLAY,
    text: "Use +1 (212) 555-0123",
  });
  assert.equal(result.prefix, false);

  const called = readDialInput(result.suggest.fill, { live: false });
  assert.equal(called.kind, "ready");
  assert.equal(called.number, US);
  assert.equal(called.message, US_READY);

  const notNanp = readDialInput("+2121550123", { live: false });
  assert.equal(notNanp.kind, "ready");
  assert.equal(notNanp.number, "+2121550123");
  assert.equal(notNanp.suggest ?? null, null);
});

test("readDialInput explains extensions, letters, short codes and SIP addresses", () => {
  const ext = readDialInput("212-555-0123 x204", { live: false });
  assert.equal(ext.kind, "wrong");
  assert.equal(ext.number, "");
  assert.match(ext.message, /main number/i);
  assert.match(ext.message, /204/);
  assert.match(ext.message, /keypad/i);
  assert.match(ext.message, /during the call/i);
  assert.equal(ext.suggest?.number, US);
  assert.equal(ext.suggest?.fill, US_DISPLAY);

  const extDot = readDialInput("+1 (212) 555-0142 ext. 204", { live: false });
  assert.equal(extDot.kind, "wrong");
  assert.match(extDot.message, /keypad/i);
  assert.match(extDot.message, /204/);

  const bareExt = readDialInput("x204", { live: false });
  assert.equal(bareExt.kind, "wrong");
  assert.match(bareExt.message, /main number/i);
  assert.match(bareExt.message, /204/);
  assert.match(bareExt.message, /keypad/i);

  const letters = readDialInput("1-800-FLOWERS", { live: false });
  assert.equal(letters.kind, "wrong");
  assert.equal(letters.number, "");
  assert.match(letters.message, /digits/i);
  assert.match(letters.message, /letters/i);

  const emergency = readDialInput("911", { live: false });
  assert.equal(emergency.kind, "wrong");
  assert.equal(emergency.number, "");
  assert.match(emergency.message, /911/);
  assert.match(emergency.message, /regular phone/i);

  const shortCode = readDialInput("411", { live: false });
  assert.equal(shortCode.kind, "wrong");
  assert.match(shortCode.message, /short code/i);

  const sip = readDialInput("sip:desk@example.com", { live: false });
  assert.equal(sip.kind, "ready");
  assert.equal(sip.number, "sip:desk@example.com");
  assert.equal(sip.prefix, false);
  assert.equal(sip.message, "Will call this address");
  assert.doesNotMatch(sip.message, /SIP/i);

  const badSip = readDialInput("sip:invalid", { live: false });
  assert.equal(badSip.kind, "wrong");
  assert.equal(badSip.number, "");

  const liveSip = readDialInput("sip:desk@example.invalid", { live: true });
  assert.equal(liveSip.kind, "wrong");
  assert.equal(liveSip.number, "");
});

test("readDialInput says Will transfer to and Will call back for those boxes", () => {
  const transfer = readDialInput("(415) 555-0142", { live: false, intent: "transfer" });
  assert.equal(transfer.kind, "ready");
  assert.equal(transfer.number, "+14155550142");
  assert.equal(transfer.message, "Will transfer to +1 (415) 555-0142");
  const foreign = readDialInput("+44 20 7946 0018", { live: false, intent: "transfer" });
  assert.equal(foreign.kind, "ready");
  assert.equal(foreign.message, "Will transfer to +442079460018, outside the US and Canada");
  const callback = readDialInput("+14155550182", { live: false, intent: "callback" });
  assert.equal(callback.kind, "ready");
  assert.equal(callback.message, "Will call back +1 (415) 555-0182");
});

test("readDialInput refuses SIP addresses when a box only takes phone numbers", () => {
  const sip = readDialInput("sip:desk@example.com", { live: false, phoneOnly: true });
  assert.equal(sip.kind, "wrong");
  assert.equal(sip.number, "");
  assert.match(sip.message, /phone number/i);
  assert.doesNotMatch(sip.message, /SIP/i);
  assert.equal(readDialInput("sip:desk@example.com", { live: false }).kind, "ready");
  const foreign = readDialInput("(415) 555-0142", {
    live: true,
    intent: "callback",
    phoneOnly: true,
  });
  assert.equal(foreign.kind, "wrong");
  assert.equal(foreign.number, "");
  assert.equal(foreign.message, SAMPLE_555_MESSAGE);
});

test("readDialInput rejects sample 555 numbers only in live mode", () => {
  const demo = readDialInput("(415) 555-0181", { live: false });
  assert.equal(demo.kind, "ready");
  assert.equal(demo.number, "+14155550181");

  const live = readDialInput("(415) 555-0181", { live: true });
  assert.equal(live.kind, "wrong");
  assert.equal(live.number, "");
  assert.equal(live.message, SAMPLE_555_MESSAGE);

  const liveOkay = readDialInput("(212) 234-5678", { live: true });
  assert.equal(liveOkay.kind, "ready");
  assert.equal(liveOkay.number, "+12122345678");
  assert.equal(liveOkay.message, "Will call +1 (212) 234-5678");
});

test("readDialInput treats a name as a contact search with no dialable number", () => {
  for (const text of ["Maya", "Jordan Alvarez", "abc"]) {
    const result = readDialInput(text, { live: false });
    assert.equal(result.kind, "name", text);
    assert.equal(result.number, "", text);
    assert.equal(result.prefix, false, text);
    assert.ok(result.message.length > 0);
  }
});

test("valid() agrees with readDialInput for every dial table row", () => {
  const rows = [
    ...usInputs,
    ...foreignInputs,
    "",
    "212555",
    "+44 20",
    "21255501234",
    "(012) 555-0123",
    "(212) 155-0123",
    "+44 20 794",
    "+44 20 7946 0018 1234",
    "+2125550123",
    "212-555-0123 x204",
    "1-800-FLOWERS",
    "911",
    "411",
    "sip:desk@example.com",
    "sip:invalid",
    "sip:desk@example.invalid",
    "Maya",
    "bad number",
    "12",
    "+14155550181",
    "+141555501810abc",
  ];
  for (const live of [false, true]) {
    for (const text of rows) {
      const read = readDialInput(text, { live });
      const expected = read.kind === "ready" ? read.number : "";
      assert.equal(
        valid(text, live),
        expected,
        `${JSON.stringify(text)} live=${live}`,
      );
      if (!/^sip:/i.test(expected)) {
        assert.equal(
          valid(text, live, true),
          expected,
          `${JSON.stringify(text)} live=${live} phoneOnly`,
        );
      } else {
        assert.equal(valid(text, live, true), "", `${text} phoneOnly`);
      }
    }
  }
  assert.equal(valid("(415) 555-0181", false), "+14155550181");
  assert.equal(valid("sip:desk@example.invalid", false, true), "");
});
