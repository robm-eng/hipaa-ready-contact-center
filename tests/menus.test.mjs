import test from "node:test";
import assert from "node:assert/strict";
import { checkMenu, menuWords, pressKey, startingMenu, tidyMenu, tryMenu } from "../lib/menus.mjs";
import { ivrMenuFor, ivrMenuSsml } from "../lib/ivr.mjs";

// Literal wording captured from the live menu before moving it into menus.mjs.
const FIRST_LINE =
  "Thank you for calling Contact Center. Press 1 to speak with someone.";
const SECOND_LINE =
  "Press 2 for billing, 3 for tier 2 triage, or 4 to request a callback. Or stay on the line.";
const MENU_SSML = `<speak>${FIRST_LINE}<break time="4s"/>${SECOND_LINE}</speak>`;

const QUEUES = [
  { id: "q_intake", name: "General Support" },
  { id: "q_referral", name: "Billing" },
  { id: "q_triage", name: "Tier 2 Triage" },
];

const ROUTE = {
  phone_number: "+12028675300",
  greeting: null,
  menu_prompt: null,
  queue_map: { "1": "q_intake", "2": "q_referral", "3": "q_triage" },
  default_queue: "q_intake",
};

function wordsFor(options) {
  return menuWords(startingMenu(options));
}

test("startingMenu + menuWords match today's default menu byte for byte", () => {
  const words = wordsFor({
    route: ROUTE,
    queues: QUEUES,
    organizationName: "Contact Center",
    brandGreeting: null,
  });
  assert.equal(words.first, FIRST_LINE);
  assert.equal(words.rest, SECOND_LINE);
  assert.equal(words.choices, SECOND_LINE);
  assert.equal(ivrMenuSsml(words.first, words.rest), MENU_SSML);

  const current = ivrMenuFor({ queueMap: ROUTE.queue_map, queues: QUEUES });
  assert.equal(words.first, current.first);
  assert.equal(words.rest, current.second);
  assert.equal(words.choices, current.choices);
  assert.equal(ivrMenuSsml(words.first, words.rest), ivrMenuSsml(current.first, current.second));

  // No route at all still gives today's default menu.
  const noRoute = wordsFor({ route: null, queues: QUEUES });
  assert.equal(noRoute.first, FIRST_LINE);
  assert.equal(noRoute.rest, SECOND_LINE);
  assert.equal(ivrMenuSsml(noRoute.first, noRoute.rest), MENU_SSML);

  const content = startingMenu({ route: ROUTE, queues: QUEUES });
  assert.equal(content.greeting, "Thank you for calling Contact Center.");
  assert.deepEqual(
    content.keys.map((key) => [key.digit, key.when]),
    [["1", "first"], ["2", "later"], ["3", "later"], ["4", "later"]],
  );
  assert.deepEqual(content.keys[0].ending, { kind: "line", lineId: "q_intake" });
  assert.deepEqual(content.keys[3].ending, { kind: "callback", lineId: "q_intake" });
  assert.deepEqual(content.silence, { lineId: "q_intake" });
  assert.equal("exactWords" in content, false);
});

test("startingMenu + menuWords match the brand greeting and route greeting literals", () => {
  const named = wordsFor({
    route: { ...ROUTE, greeting: null },
    queues: QUEUES,
    organizationName: "Northstar Home Health",
    brandGreeting: null,
  });
  const expectedFirst =
    "Thank you for calling Northstar Home Health. Press 1 to speak with someone.";
  assert.equal(named.first, expectedFirst);
  assert.equal(named.rest, SECOND_LINE);
  assert.equal(
    ivrMenuSsml(named.first, named.rest),
    `<speak>${expectedFirst}<break time="4s"/>${SECOND_LINE}</speak>`,
  );
  const namedCurrent = ivrMenuFor({ organizationName: "Northstar Home Health" });
  assert.equal(named.first, namedCurrent.first);
  assert.equal(named.rest, namedCurrent.second);

  const brand = wordsFor({
    route: { ...ROUTE, greeting: null },
    queues: QUEUES,
    organizationName: "Northstar",
    brandGreeting: "Thank you for calling Northstar Home Health.",
  });
  assert.equal(brand.first, expectedFirst);
  assert.equal(brand.rest, SECOND_LINE);

  const routeGreeting = wordsFor({
    route: { ...ROUTE, greeting: "Thank you for calling the QA line." },
    queues: QUEUES,
    organizationName: "Northstar",
    brandGreeting: "Thank you for calling Northstar.",
  });
  const qaFirst = "Thank you for calling the QA line. Press 1 to speak with someone.";
  assert.equal(routeGreeting.first, qaFirst);
  assert.equal(
    ivrMenuSsml(routeGreeting.first, routeGreeting.rest),
    `<speak>${qaFirst}<break time="4s"/>${SECOND_LINE}</speak>`,
  );
  const qaCurrent = ivrMenuFor({
    greeting: "Thank you for calling the QA line.",
    organizationName: "Northstar",
  });
  assert.equal(routeGreeting.first, qaCurrent.first);
  assert.equal(routeGreeting.rest, qaCurrent.second);
});

test("startingMenu + menuWords match renamed queues and queues without a name", () => {
  const renamedQueues = [
    { id: "q_intake", name: "Front Desk" },
    { id: "q_referral", name: "Care Coordination" },
    { id: "q_triage", name: "Clinical Line" },
  ];
  const renamed = wordsFor({ route: ROUTE, queues: renamedQueues });
  const renamedSecond =
    "Press 2 for care coordination, 3 for clinical line, or 4 to request a callback. Or stay on the line.";
  assert.equal(renamed.first, FIRST_LINE);
  assert.equal(renamed.rest, renamedSecond);
  assert.equal(
    ivrMenuSsml(renamed.first, renamed.rest),
    `<speak>${FIRST_LINE}<break time="4s"/>${renamedSecond}</speak>`,
  );
  const renamedCurrent = ivrMenuFor({ queues: renamedQueues });
  assert.equal(renamed.first, renamedCurrent.first);
  assert.equal(renamed.rest, renamedCurrent.second);

  // Queue records with no name use today's fallback queue words.
  const unnamedQueues = [{ id: "q_intake" }, { id: "q_referral" }, { id: "q_triage" }];
  const unnamed = wordsFor({ route: ROUTE, queues: unnamedQueues });
  assert.equal(unnamed.first, FIRST_LINE);
  assert.equal(unnamed.rest, SECOND_LINE);
  const unnamedCurrent = ivrMenuFor({ queues: unnamedQueues });
  assert.equal(unnamed.first, unnamedCurrent.first);
  assert.equal(unnamed.rest, unnamedCurrent.second);

  // Queues present but with an empty name are not read out; key 4 is not read out either.
  const emptyQueues = [
    { id: "q_intake", name: "" },
    { id: "q_referral", name: "" },
    { id: "q_triage", name: "" },
  ];
  const empty = wordsFor({ route: ROUTE, queues: emptyQueues });
  assert.equal(empty.first, FIRST_LINE);
  assert.equal(empty.rest, "");
  assert.equal(empty.choices, "Press 1 to speak with someone.");
  assert.equal(ivrMenuSsml(empty.first, empty.rest), `<speak>${FIRST_LINE}</speak>`);
  const emptyCurrent = ivrMenuFor({ queues: emptyQueues });
  assert.equal(empty.first, emptyCurrent.first);
  assert.equal(empty.rest, emptyCurrent.second);
  assert.equal(empty.choices, emptyCurrent.choices);

  const emptyContent = startingMenu({ route: ROUTE, queues: emptyQueues });
  assert.deepEqual(
    emptyContent.keys.map((key) => [key.digit, key.when]),
    [["1", "first"], ["2", "silent"], ["3", "silent"], ["4", "silent"]],
  );
});

test("startingMenu + menuWords match fewer keys and a number with no callback key read out", () => {
  const partialRoute = {
    ...ROUTE,
    queue_map: { "1": "q_intake", "2": "q_referral" },
  };
  const partial = wordsFor({ route: partialRoute, queues: QUEUES });
  const partialSecond =
    "Press 2 for billing, or 4 to request a callback. Or stay on the line.";
  assert.equal(partial.first, FIRST_LINE);
  assert.equal(partial.rest, partialSecond);
  assert.equal(
    ivrMenuSsml(partial.first, partial.rest),
    `<speak>${FIRST_LINE}<break time="4s"/>${partialSecond}</speak>`,
  );
  const partialCurrent = ivrMenuFor({ queueMap: partialRoute.queue_map, queues: QUEUES });
  assert.equal(partial.first, partialCurrent.first);
  assert.equal(partial.rest, partialCurrent.second);
  assert.equal(partial.choices, partialCurrent.choices);

  const oneRoute = { ...ROUTE, queue_map: { "1": "q_triage" } };
  const one = wordsFor({ route: oneRoute, queues: QUEUES });
  assert.equal(one.first, FIRST_LINE);
  assert.equal(one.rest, "");
  assert.equal(one.choices, "Press 1 to speak with someone.");
  assert.equal(ivrMenuSsml(one.first, one.rest), `<speak>${FIRST_LINE}</speak>`);
  const oneCurrent = ivrMenuFor({ queueMap: oneRoute.queue_map, queues: QUEUES });
  assert.equal(one.first, oneCurrent.first);
  assert.equal(one.rest, oneCurrent.second);
  assert.equal(one.choices, oneCurrent.choices);

  // A menu whose keys do not include a callback key says the same words without it.
  const noCallback = {
    greeting: "Thank you for calling Contact Center.",
    keys: [
      {
        digit: "1",
        words: "to speak with someone",
        when: "first",
        ending: { kind: "line", lineId: "q_intake" },
      },
      {
        digit: "2",
        words: "for billing",
        when: "later",
        ending: { kind: "line", lineId: "q_referral" },
      },
      {
        digit: "3",
        words: "for tier 2 triage",
        when: "later",
        ending: { kind: "line", lineId: "q_triage" },
      },
    ],
    silence: { lineId: "q_intake" },
  };
  const noCallbackWords = menuWords(noCallback);
  const noCallbackSecond =
    "Press 2 for billing, or 3 for tier 2 triage. Or stay on the line.";
  assert.equal(noCallbackWords.first, FIRST_LINE);
  assert.equal(noCallbackWords.rest, noCallbackSecond);
  assert.equal(
    ivrMenuSsml(noCallbackWords.first, noCallbackWords.rest),
    `<speak>${FIRST_LINE}<break time="4s"/>${noCallbackSecond}</speak>`,
  );

  // An empty queue map still falls back to today's default map.
  const emptyMap = wordsFor({ route: { ...ROUTE, queue_map: {} }, queues: QUEUES });
  assert.equal(emptyMap.first, FIRST_LINE);
  assert.equal(emptyMap.rest, SECOND_LINE);
  const emptyMapCurrent = ivrMenuFor({ queueMap: {}, queues: QUEUES });
  assert.equal(emptyMap.first, emptyMapCurrent.first);
  assert.equal(emptyMap.rest, emptyMapCurrent.second);
});

test("startingMenu + menuWords match a saved menu_prompt spoken as it is", () => {
  const prompt = "Welcome to Northstar. Press 1 for help.";
  const route = { ...ROUTE, menu_prompt: `  ${prompt}  `, queue_map: { "1": "q_intake" } };
  const words = wordsFor({
    route,
    queues: QUEUES,
    organizationName: "Northstar",
    brandGreeting: null,
  });
  assert.equal(words.first, prompt);
  assert.equal(words.rest, "");
  assert.equal(words.choices, prompt);
  assert.equal(ivrMenuSsml(words.first, words.rest), `<speak>${prompt}</speak>`);
  const current = ivrMenuFor({ organizationName: "Northstar", menuPrompt: prompt });
  assert.equal(words.first, current.first);
  assert.equal(words.rest, current.second);
  assert.equal(words.choices, current.choices);

  const content = startingMenu({ route, queues: QUEUES, organizationName: "Northstar" });
  assert.equal(content.exactWords, prompt);

  const escapedPrompt = "Welcome to A&B. Press 1 for help.";
  const escaped = wordsFor({
    route: { ...ROUTE, menu_prompt: escapedPrompt },
    queues: QUEUES,
  });
  assert.equal(
    ivrMenuSsml(escaped.first, escaped.rest),
    "<speak>Welcome to A&amp;B. Press 1 for help.</speak>",
  );
  const escapedCurrent = ivrMenuFor({ menuPrompt: escapedPrompt });
  assert.equal(
    ivrMenuSsml(escaped.first, escaped.rest),
    ivrMenuSsml(escapedCurrent.first, escapedCurrent.second),
  );
});

const LINES = [
  { id: "q_intake", name: "General Support", hasStaff: true, afterHoursMessage: "" },
  { id: "q_referral", name: "Billing", hasStaff: true, afterHoursMessage: "" },
  { id: "q_triage", name: "Tier 2 Triage", hasStaff: false, afterHoursMessage: "" },
];

function cleanContent(overrides = {}) {
  return {
    greeting: "Thank you for calling Contact Center.",
    keys: [
      {
        digit: "1",
        words: "to speak with someone",
        when: "first",
        ending: { kind: "line", lineId: "q_intake" },
      },
      {
        digit: "2",
        words: "for nurse triage",
        when: "later",
        ending: { kind: "line", lineId: "q_triage" },
      },
      {
        digit: "9",
        words: "",
        when: "silent",
        ending: { kind: "message", text: "We are at 12 Sample Street. Goodbye." },
      },
    ],
    silence: { lineId: "q_intake" },
    ...overrides,
  };
}

test("checkMenu: a clean starting menu passes with warnings only for lines nobody staffs", () => {
  const start = startingMenu({ route: ROUTE, queues: QUEUES });
  const clean = checkMenu(start, { lines: LINES });
  assert.deepEqual(clean.problems, []);
  assert.deepEqual(
    clean.warnings.map((item) => [item.code, item.key]),
    [["no_staff", "3"]],
  );
  assert.match(clean.warnings[0].message, /Tier 2 Triage/);
});

test("checkMenu: each problem blocks and names the field it belongs to", () => {
  const codes = (content, opts = { lines: LINES }) =>
    checkMenu(content, opts).problems.map((item) => [item.code, item.key]);

  assert.deepEqual(codes(cleanContent({ greeting: "  " })), [["greeting_empty", "greeting"]]);
  assert.deepEqual(codes(cleanContent({ greeting: "x".repeat(301) })), [
    ["greeting_too_long", "greeting"],
  ]);

  const noKeys = cleanContent({ keys: [] });
  assert.deepEqual(codes(noKeys).map(([code]) => code), ["no_keys", "silence_line"].filter(() => false).concat(["no_keys"]));

  const nine = cleanContent();
  nine.keys = Array.from({ length: 9 }, (_, index) => ({
    digit: String(index + 1),
    words: "for help",
    when: "later",
    ending: { kind: "line", lineId: "q_intake" },
  }));
  nine.keys[8].digit = "0";
  assert.ok(codes(nine).some(([code]) => code === "too_many_keys"));

  const digits = cleanContent();
  digits.keys[1].digit = "x";
  digits.keys[2].digit = "1";
  assert.deepEqual(
    codes(digits).filter(([code]) => code === "bad_digit" || code === "duplicate_digit"),
    [["bad_digit", "x"], ["duplicate_digit", "1"]],
  );

  const words = cleanContent();
  words.keys[0].words = "   ";
  assert.deepEqual(codes(words), [["words_empty", "1"]]);
  words.keys[0].words = "w".repeat(81);
  assert.deepEqual(codes(words), [["words_too_long", "1"]]);

  const silent = cleanContent();
  silent.keys[2].words = "";
  assert.deepEqual(codes(silent), []);

  const lineMissing = cleanContent();
  lineMissing.keys[0].ending = { kind: "line", lineId: "" };
  assert.deepEqual(codes(lineMissing), [["line_missing", "1"]]);
  const lineUnknown = cleanContent();
  lineUnknown.keys[0].ending = { kind: "line", lineId: "q_gone" };
  assert.deepEqual(codes(lineUnknown), [["line_unknown", "1"]]);
  const silenceGone = cleanContent({ silence: { lineId: "q_gone" } });
  assert.deepEqual(codes(silenceGone), [["line_unknown", "silence"]]);
  assert.deepEqual(codes(cleanContent({ silence: { lineId: "" } })), [["silence_line", "silence"]]);

  const messageEmpty = cleanContent();
  messageEmpty.keys[2].ending = { kind: "message", text: "  " };
  assert.deepEqual(codes(messageEmpty), [["message_empty", "9"]]);
  const messageLong = cleanContent();
  messageLong.keys[2].ending = { kind: "message", text: "m".repeat(501) };
  assert.deepEqual(codes(messageLong), [["message_too_long", "9"]]);

  const phi = cleanContent();
  phi.keys[2].ending = { kind: "message", text: "Call 555-010-1234 for help." };
  assert.deepEqual(codes(phi), [["personal_details", "9"]]);
  const phiGreeting = cleanContent({ greeting: "Call me at someone@example.com." });
  assert.deepEqual(codes(phiGreeting), [["personal_details", "greeting"]]);
});

test("checkMenu: no key read out blocks, and only lines supplied are checked", () => {
  const allSilent = cleanContent();
  for (const key of allSilent.keys) key.when = "silent";
  assert.deepEqual(
    checkMenu(allSilent, { lines: LINES }).problems.map((item) => item.code),
    ["no_readout"],
  );
  const unknown = cleanContent({ silence: { lineId: "q_gone" } });
  assert.equal(checkMenu(unknown).problems.some((item) => item.code === "line_unknown"), false);
  assert.deepEqual(checkMenu(unknown, { lines: LINES }).problems.map((item) => item.code), [
    "line_unknown",
  ]);
});

test("checkMenu: the spoken SSML with the longest after-hours message in front must fit 3,000 characters", () => {
  const content = cleanContent({ greeting: "x".repeat(280) });
  content.keys[0].words = "y".repeat(80);
  content.keys[1].words = "z".repeat(80);
  content.keys[1].ending = { kind: "line", lineId: "q_referral" };
  const near = checkMenu(content, { lines: LINES });
  assert.equal(near.problems.some((item) => item.code === "too_long"), false);
  const longLines = LINES.map((line) => ({ ...line, afterHoursMessage: "a".repeat(2900) }));
  const tooLong = checkMenu(content, { lines: longLines });
  assert.equal(tooLong.problems.some((item) => item.code === "too_long" && item.key === null), true);
});

test("pressKey: keys go to their ending, silence goes to the silence line, one wrong key repeats", () => {
  const content = cleanContent();
  assert.deepEqual(pressKey(content, { digit: "1" }), {
    kind: "go",
    ending: { kind: "line", lineId: "q_intake" },
    by: "1",
  });
  assert.deepEqual(pressKey(content, { digit: "9" }), {
    kind: "go",
    ending: { kind: "message", text: "We are at 12 Sample Street. Goodbye." },
    by: "9",
  });
  assert.deepEqual(pressKey(content, { digit: null }), {
    kind: "go",
    ending: { kind: "line", lineId: "q_intake" },
    by: "silence",
  });
  assert.deepEqual(pressKey(content, { digit: "7" }), { kind: "repeat" });
  assert.deepEqual(pressKey(content, { digit: "7", wrongBefore: true }), {
    kind: "go",
    ending: { kind: "line", lineId: "q_intake" },
    by: "7",
  });
});

test("tryMenu: reads the menu, shows the one repeat, and ends where the call would", () => {
  const content = cleanContent();
  const trail = tryMenu(content, ["7", "2"]);
  assert.deepEqual(trail, [
    {
      who: "menu",
      text: "Thank you for calling Contact Center. Press 1 to speak with someone.",
    },
    { who: "menu", text: "Press 2 for nurse triage. Or stay on the line." },
    { who: "caller", text: "7" },
    { who: "menu", text: "That was not a valid choice. Press 2 for nurse triage. Or stay on the line." },
    { who: "caller", text: "2" },
    { who: "end", ending: { kind: "line", lineId: "q_triage" } },
  ]);
  assert.deepEqual(tryMenu(content, [null]).at(-1), {
    who: "end",
    ending: { kind: "line", lineId: "q_intake" },
  });
  assert.deepEqual(tryMenu(content, ["7", "8"]).slice(-2), [
    { who: "caller", text: "8" },
    { who: "end", ending: { kind: "line", lineId: "q_intake" } },
  ]);
  assert.deepEqual(tryMenu(content, ["9"]).at(-1), {
    who: "end",
    ending: { kind: "message", text: "We are at 12 Sample Street. Goodbye." },
  });
  assert.throws(() => tryMenu(cleanContent({ greeting: "" }), ["1"]), /problems/);
});

test("checkMenu: a key's when must be first, later or silent", () => {
  const content = cleanContent();
  content.keys[1].when = "sometimes";
  const checked = checkMenu(content, { lines: LINES });
  assert.equal(
    checked.problems.some((item) => item.code === "bad_when" && item.key === "2"),
    true,
  );
  content.keys[1].when = "later";
  assert.equal(
    checkMenu(content, { lines: LINES }).problems.some((item) => item.code === "bad_when"),
    false,
  );
});

test("checkMenu: after-hours message naming a missing or wrong key warns on silence", () => {
  const lines = LINES.map((line) =>
    line.id === "q_intake"
      ? { ...line, afterHoursMessage: "Press 4 to request a callback." }
      : line,
  );
  // Key 4 is missing from cleanContent: callers are told to press a missing key.
  let checked = checkMenu(cleanContent(), { lines });
  assert.deepEqual(
    checked.warnings.filter((item) => item.code === "after_hours_key"),
    [
      {
        code: "after_hours_key",
        key: "silence",
        message:
          "Outside opening hours callers are told to press 4 for a callback, but key 4 doesn't do that.",
      },
    ],
  );
  // Key 4 exists but goes to a line, while the message says callback: still warns.
  const content = cleanContent();
  content.keys.push({
    digit: "4",
    words: "for referrals",
    when: "later",
    ending: { kind: "line", lineId: "q_referral" },
  });
  checked = checkMenu(content, { lines });
  assert.equal(
    checked.warnings.some((item) => item.code === "after_hours_key" && item.key === "silence"),
    true,
  );
  // Key 4 is a callback key: no warning.
  content.keys.at(-1).ending = { kind: "callback", lineId: "q_intake" };
  assert.equal(
    checkMenu(content, { lines }).warnings.some((item) => item.code === "after_hours_key"),
    false,
  );
  // A missing key named without callback words still warns.
  const plainLines = LINES.map((line) =>
    line.id === "q_intake" ? { ...line, afterHoursMessage: "Press 7 for directions." } : line,
  );
  const plain = checkMenu(cleanContent(), { lines: plainLines });
  assert.equal(
    plain.warnings.some((item) => item.code === "after_hours_key" && item.key === "silence"),
    true,
  );
});

test("tidyMenu: keeps agreed fields, trims, stringifies digits and drops exactWords", () => {
  const tidy = tidyMenu({
    greeting: "  Thank you for calling.  ",
    exactWords: "Old prompt that must not stay on a draft.",
    extra: "drop me",
    keys: [
      {
        digit: 1,
        words: " to speak with someone ",
        when: "first",
        extra: true,
        ending: { kind: "line", lineId: " q_intake ", ignored: 1 },
      },
      {
        digit: "9",
        words: "",
        when: "silent",
        ending: { kind: "message", text: "  Goodbye.  " },
      },
    ],
    silence: { lineId: " q_intake ", extra: false },
  });
  assert.deepEqual(tidy, {
    greeting: "Thank you for calling.",
    keys: [
      {
        digit: "1",
        words: "to speak with someone",
        when: "first",
        ending: { kind: "line", lineId: "q_intake" },
      },
      {
        digit: "9",
        words: "",
        when: "silent",
        ending: { kind: "message", text: "Goodbye." },
      },
    ],
    silence: { lineId: "q_intake" },
  });
  assert.equal("exactWords" in tidy, false);
  // An unfinished draft is fine as long as the shape is sane.
  assert.deepEqual(tidyMenu({ greeting: "", keys: [] }), {
    greeting: "",
    keys: [],
    silence: { lineId: "" },
  });
  // A draft over 8 keys but within 12 is still saved; publish checks it later.
  const twelve = {
    greeting: "Hello.",
    keys: Array.from({ length: 12 }, (_, index) => ({
      digit: String(index % 10),
      words: "for help",
      when: "later",
      ending: { kind: "line", lineId: "q_intake" },
    })),
    silence: { lineId: "q_intake" },
  };
  assert.equal(tidyMenu(twelve).keys.length, 12);
});

test("tidyMenu: throws for a bad shape, over 12 keys or over 20 KB", () => {
  assert.throws(() => tidyMenu(null), /object/);
  assert.throws(() => tidyMenu({ greeting: "hi", keys: "nope" }), /list of keys/);
  assert.throws(() => tidyMenu({ greeting: 5, keys: [] }), /must be text/);
  assert.throws(() => tidyMenu({ greeting: "hi", keys: [{ digit: "1", words: "x", ending: "bad" }] }), /where it leads/);
  assert.throws(() => tidyMenu({ greeting: "hi", keys: [1] }), /not a valid key/);
  const tooMany = {
    greeting: "Hello.",
    keys: Array.from({ length: 13 }, (_, index) => ({
      digit: String(index % 10),
      words: "for help",
      when: "later",
      ending: { kind: "line", lineId: "q_intake" },
    })),
    silence: { lineId: "q_intake" },
  };
  assert.throws(() => tidyMenu(tooMany), (error) => error.code === "MENU_TOO_MANY_KEYS");
  // Greeting is capped at 300 by checkMenu, but a draft with many long fields
  // can still exceed 20 KB before publish; tidyMenu refuses it up front.
  const huge = {
    greeting: "x".repeat(19000),
    keys: Array.from({ length: 12 }, (_, index) => ({
      digit: String(index % 10),
      words: "w".repeat(80),
      when: "later",
      ending: { kind: "message", text: "m".repeat(500) },
    })),
    silence: { lineId: "q_intake" },
  };
  assert.throws(() => tidyMenu(huge), (error) => error.code === "MENU_TOO_BIG");
});
