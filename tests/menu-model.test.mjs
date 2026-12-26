import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_KEYS,
  addKey,
  callerStepLabel,
  changeSentences,
  cloneContent,
  digitOptions,
  endingSentence,
  endingForKind,
  endingSummary,
  feedbackForKey,
  freeDigits,
  lineChoices,
  lineName,
  moveKey,
  nextVersion,
  phoneNumberLabel,
  publishStateLabel,
  removeKey,
  sameContent,
  savedContent,
  setGreeting,
  setKeyEndingKind,
  setKeyLine,
  setKeyMessage,
  setSilence,
  unplacedFeedback,
  updateKey,
  versionMeta,
  versionsNewestFirst,
  whenLabel,
  wordsStartWithPress,
  workingContent,
} from "../components/menu/model.mjs";

const LINES = [
  { id: "q_intake", name: "General Support" },
  { id: "q_referral", name: "Billing" },
  { id: "q_triage", name: "Tier 2 Triage" },
];

function baseContent() {
  return {
    greeting: "Thank you for calling Contact Center.",
    keys: [
      { digit: "1", words: "to speak with someone", when: "first", ending: { kind: "line", lineId: "q_intake" } },
      { digit: "2", words: "for referral coordination", when: "later", ending: { kind: "line", lineId: "q_referral" } },
      { digit: "3", words: "for nurse triage", when: "later", ending: { kind: "line", lineId: "q_triage" } },
      { digit: "4", words: "to request a callback", when: "later", ending: { kind: "callback", lineId: "q_intake" } },
    ],
    silence: { lineId: "q_intake" },
  };
}

test("working content uses the draft first, copies it, and drops exactWords", () => {
  const live = { ...baseContent(), exactWords: "Old typed prompt." };
  const draft = setGreeting(baseContent(), "Draft greeting.");
  const number = { live: { content: live }, draft: { content: draft } };
  const working = workingContent(number);
  assert.equal(working.greeting, "Draft greeting.");
  assert.equal("exactWords" in working, false);
  working.keys[0].words = "changed locally";
  assert.equal(number.draft.content.keys[0].words, "to speak with someone");

  const starting = workingContent({ live: { content: live }, draft: null });
  assert.equal("exactWords" in starting, false);
  assert.equal(starting.greeting, live.greeting);

  const empty = workingContent({ live: null, draft: null });
  assert.deepEqual(empty, { greeting: "", keys: [], silence: { lineId: "" } });
  assert.equal(savedContent({ live: { content: live }, draft: { content: draft } }).greeting, "Draft greeting.");
});

test("same content ignores exactWords but sees every menu change", () => {
  const a = baseContent();
  const b = cloneContent(a);
  b.exactWords = "typed prompt";
  assert.equal(sameContent(a, b), true);
  assert.equal(sameContent(a, setGreeting(a, "Different.")), false);
  assert.equal(sameContent(a, updateKey(a, 0, { words: "to reach us" })), false);
  assert.equal(sameContent(a, updateKey(a, 0, { when: "later" })), false);
  assert.equal(sameContent(a, setKeyLine(a, 2, "q_referral")), false);
  assert.equal(sameContent(a, setSilence(a, "q_referral")), false);
  assert.equal(sameContent(a, moveKey(a, 0, 1)), false);
});

test("only free digits are offered, and a key keeps its own digit while fixing it", () => {
  const content = baseContent();
  assert.deepEqual(freeDigits(content.keys), ["5", "6", "7", "8", "9", "0"]);
  assert.deepEqual(digitOptions(content, 1), ["2", "5", "6", "7", "8", "9", "0"]);
  const duplicated = cloneContent(content);
  duplicated.keys[1].digit = "1";
  assert.ok(digitOptions(duplicated, 1).includes("1"));
  assert.equal(digitOptions(duplicated, 1).includes("2"), true);
  assert.equal(digitOptions(duplicated, 0).includes("1"), true);
  assert.equal(digitOptions(duplicated, 0).includes("3"), false);
});

test("editing helpers never mutate the content they are given", () => {
  const content = baseContent();
  const next = setGreeting(content, "New greeting.");
  assert.equal(content.greeting, "Thank you for calling Contact Center.");
  assert.equal(next.greeting, "New greeting.");

  const silence = setSilence(content, "q_triage");
  assert.equal(silence.silence.lineId, "q_triage");
  assert.equal(content.silence.lineId, "q_intake");

  const key = updateKey(content, 0, { words: "to talk to a nurse" });
  assert.equal(key.keys[0].words, "to talk to a nurse");
  assert.equal(content.keys[0].words, "to speak with someone");
  assert.equal(updateKey(content, 99, { words: "nope" }).keys.length, content.keys.length);
});

test("ending kinds keep a line when switching between line and callback and a message only for messages", () => {
  const lineEnding = { kind: "line", lineId: "q_triage" };
  assert.deepEqual(endingForKind(lineEnding, "callback", LINES), { kind: "callback", lineId: "q_triage" });
  assert.deepEqual(endingForKind({ kind: "callback", lineId: "q_triage" }, "line", LINES), {
    kind: "line",
    lineId: "q_triage",
  });
  assert.deepEqual(endingForKind({ kind: "message", text: "We are at 12 Sample Street." }, "line", LINES), {
    kind: "line",
    lineId: "q_intake",
  });
  assert.deepEqual(endingForKind(lineEnding, "message", LINES), { kind: "message", text: "" });
  assert.deepEqual(
    endingForKind({ kind: "message", text: "Goodbye." }, "message", LINES),
    { kind: "message", text: "Goodbye." },
  );

  const content = baseContent();
  const message = setKeyEndingKind(content, 0, "message", LINES);
  assert.equal(message.keys[0].ending.kind, "message");
  const text = setKeyMessage(message, 0, "We are at 12 Sample Street.");
  assert.equal(text.keys[0].ending.text, "We are at 12 Sample Street.");
  assert.equal(message.keys[0].ending.text, "");
  const callback = setKeyEndingKind(text, 0, "callback", LINES);
  assert.equal(callback.keys[0].ending.kind, "callback");
  assert.equal(setKeyLine(callback, 0, "q_referral").keys[0].ending.lineId, "q_referral");
});

test("add, remove and move keys pick free digits, respect eight keys, and stop at the ends", () => {
  const content = baseContent();
  const added = addKey(content, LINES);
  assert.equal(added.keys.length, 5);
  assert.equal(added.keys[4].digit, "5");
  assert.equal(added.keys[4].when, "later");
  assert.deepEqual(added.keys[4].ending, { kind: "line", lineId: "q_intake" });

  let full = content;
  for (let i = 0; i < 6; i += 1) full = addKey(full, LINES);
  assert.equal(full.keys.length, MAX_KEYS);
  assert.equal(addKey(full, LINES).keys.length, MAX_KEYS);

  const removed = removeKey(content, 1);
  assert.deepEqual(removed.keys.map((key) => key.digit), ["1", "3", "4"]);
  assert.equal(removeKey(content, -1).keys.length, content.keys.length);
  assert.equal(removeKey(content, 99).keys.length, content.keys.length);

  const moved = moveKey(content, 2, -1);
  assert.deepEqual(moved.keys.map((key) => key.digit), ["1", "3", "2", "4"]);
  assert.deepEqual(moveKey(content, 0, -1).keys.map((key) => key.digit), ["1", "2", "3", "4"]);
  assert.deepEqual(moveKey(content, 3, 1).keys.map((key) => key.digit), ["1", "2", "3", "4"]);
});

test("line names and endings read in plain words", () => {
  assert.equal(lineName(LINES, "q_triage"), "Tier 2 Triage");
  assert.equal(lineName(LINES, "gone"), "a line that is no longer there");
  assert.equal(lineName(LINES, ""), "no line yet");
  assert.deepEqual(lineChoices(LINES, "gone").at(-1), { id: "gone", name: "Line no longer exists" });
  assert.equal(lineChoices(LINES, "q_intake").length, 3);

  assert.equal(endingSentence({ kind: "line", lineId: "q_referral" }, LINES), "goes to Billing");
  assert.equal(endingSummary({ kind: "line", lineId: "q_referral" }, LINES), "Goes to Billing");
  assert.equal(
    endingSentence({ kind: "callback", lineId: "q_intake" }, LINES),
    "asks for a callback on General Support",
  );
  assert.equal(
    endingSummary({ kind: "message", text: "We are at 12 Sample Street. Goodbye." }, LINES),
    "Says “We are at 12 Sample Street. Goodbye.” and hangs up",
  );
  assert.equal(endingSummary({ kind: "message", text: " " }, LINES), "Says a message and hangs up");
  assert.equal(whenLabel("first"), "Right away, after the greeting");
  assert.equal(whenLabel("later"), "After the 4 second pause");
  assert.equal(whenLabel("silent"), "Works, but isn't read out");
  assert.equal(whenLabel("anything else"), "After the 4 second pause");
});

test("publish changes name what a caller notices, one sentence per change", () => {
  const before = baseContent();
  const moved = setKeyLine(before, 2, "q_referral");
  assert.deepEqual(changeSentences(before, moved, LINES), [
    "Key 3 now goes to Billing.",
  ]);

  assert.deepEqual(changeSentences(before, before, LINES), []);

  const words = updateKey(before, 1, { words: "for referrals" });
  assert.deepEqual(changeSentences(before, words, LINES), [
    "Key 2 now says “for referrals”.",
  ]);

  const timing = updateKey(before, 0, { when: "silent" });
  assert.deepEqual(changeSentences(before, timing, LINES), [
    "Key 1 now works without being read out.",
  ]);
  assert.deepEqual(changeSentences(before, updateKey(before, 0, { when: "later" }), LINES), [
    "Key 1 is now read after the 4 second pause.",
  ]);

  const greeting = setGreeting(before, "Thanks for calling.");
  assert.deepEqual(changeSentences(before, greeting, LINES), [
    "Greeting now says “Thanks for calling.”",
  ]);

  const silence = setSilence(before, "q_referral");
  assert.deepEqual(changeSentences(before, silence, LINES), [
    "Callers who press no key now go to Billing.",
  ]);

  const addedKey = {
    ...cloneContent(before),
    keys: [
      ...cloneContent(before).keys,
      { digit: "5", words: "for our address", when: "later", ending: { kind: "message", text: "We are at 12 Sample Street." } },
    ],
  };
  assert.deepEqual(changeSentences(before, addedKey, LINES), [
    "Key 5 is added and says “We are at 12 Sample Street.” and hangs up.",
  ]);

  const removedKey = removeKey(before, 3);
  assert.deepEqual(changeSentences(before, removedKey, LINES), ["Key 4 is removed."]);

  const reordered = moveKey(before, 2, -1);
  assert.deepEqual(changeSentences(before, reordered, LINES), [
    "Keys are now read in this order: 1, 3, 2, 4.",
  ]);

  const oldPrompt = { ...cloneContent(before), exactWords: "Press 1 to talk to us." };
  assert.deepEqual(changeSentences(oldPrompt, before, LINES), [
    "The menu no longer uses the typed prompt from the old setup.",
  ]);

  const callbackToLine = setKeyEndingKind(before, 3, "line", LINES);
  assert.equal(
    changeSentences(before, callbackToLine, LINES).includes("Key 4 now goes to General Support."),
    true,
  );
  const lineToCallback = setKeyEndingKind(before, 1, "callback", LINES);
  assert.equal(
    changeSentences(before, lineToCallback, LINES).includes(
      "Key 2 now asks for a callback on Billing.",
    ),
    true,
  );
});

test("versions are newest first and the next version counts past both history and live", () => {
  assert.equal(nextVersion({ live: { version: null }, versions: [] }), 2);
  assert.equal(
    nextVersion({ live: { version: 2 }, versions: [{ version: 2 }, { version: 1 }] }),
    3,
  );
  assert.equal(
    nextVersion({ live: { version: 3 }, versions: [{ version: 5 }, { version: 3 }] }),
    6,
  );

  const sorted = versionsNewestFirst({
    versions: [{ version: 1 }, { version: 3 }, { version: 2 }],
  });
  assert.deepEqual(sorted.map((item) => item.version), [3, 2, 1]);

  assert.equal(versionMeta({ by: "Maya Chen", from: null }), "Published by Maya Chen");
  assert.equal(versionMeta({ by: null }), "Menu before the builder");
  assert.equal(versionMeta({ by: "Luis Ortega", from: 2 }), "Published by Luis Ortega · Put back from version 2");
});

test("state label says draft, live, starting or unsaved", () => {
  const at = "2026-12-20T15:00:00.000Z";
  assert.equal(publishStateLabel({ live: { version: 2, at }, draft: { content: {} } }, false).startsWith("Draft · last published"), true);
  assert.equal(publishStateLabel({ live: { version: 2, at }, draft: null }, false), "Live version 2");
  assert.equal(publishStateLabel({ live: { version: null, at: null }, draft: null }, false), "Starting menu · nothing published yet");
  assert.equal(publishStateLabel({ live: { version: 2, at }, draft: null }, true), "Unsaved changes");
});

test("phone numbers show with label and friendly formatting; press words are flagged", () => {
  assert.equal(phoneNumberLabel({ number: "+14155550190", label: "Main line" }), "Main line, +1 (415) 555-0190");
  assert.equal(phoneNumberLabel({ number: "+14155550190", label: "" }), "+1 (415) 555-0190");
  assert.equal(phoneNumberLabel({ number: "sip:desk@example.test", label: "Desk" }), "Desk, sip:desk@example.test");
  assert.equal(wordsStartWithPress("Press 3 for help"), true);
  assert.equal(wordsStartWithPress("  press 2"), true);
  assert.equal(wordsStartWithPress("to speak with someone"), false);
  assert.equal(wordsStartWithPress("pressed into service"), false);
});

test("try-it caller labels and feedback placement", () => {
  assert.equal(callerStepLabel("2"), "Pressed 2");
  assert.equal(callerStepLabel("Pressed 2"), "Pressed 2");
  assert.equal(callerStepLabel(null), "Said nothing");
  assert.equal(callerStepLabel("silence"), "Said nothing");
  assert.equal(callerStepLabel(""), "Said nothing");

  const problems = [
    { key: "greeting", message: "Add a greeting." },
    { key: "2", message: "Key 2 has no words." },
    { key: "silence", message: "Pick a line for no key." },
    { key: null, message: "Too long overall." },
    { key: "exactWords", message: "A draft cannot carry the old prompt." },
  ];
  assert.deepEqual(feedbackForKey(problems, "greeting").map((p) => p.message), ["Add a greeting."]);
  assert.deepEqual(feedbackForKey(problems, "2").map((p) => p.message), ["Key 2 has no words."]);
  assert.deepEqual(
    unplacedFeedback(problems, baseContent().keys).map((p) => p.message),
    ["Too long overall.", "A draft cannot carry the old prompt."],
  );
});
