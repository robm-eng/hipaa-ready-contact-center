import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";

process.env.CC_LOCAL_DB_PATH = ":memory:";
delete process.env.CC_OPERATOR_PASSWORD;
for (const key of [
  "TELNYX_API_KEY",
  "TELNYX_PUBLIC_KEY",
  "TELNYX_CONNECTION_ID",
  "TELNYX_FROM_NUMBER",
  "TELNYX_FAX_APPLICATION_ID",
  "TELNYX_MESSAGING_PROFILE_ID",
  "CC_FEATURE_AI_ASSISTANTS",
]) {
  delete process.env[key];
}

const { sql } = await import("../lib/db.mjs");
const { createCallEngine } = await import("../lib/call-engine.mjs");
const { captureEngineRecords } = await import("../lib/center/calls.mjs");
const { MemoryStore, SqliteStore } = await import("../lib/center/store.mjs");
const { ActorStore } = await import("../lib/center/edge/storage.mjs");
const { openCenter } = await import("../lib/center/center.mjs");
const { appPlans } = await import("../lib/center/plans.mjs");
const { menuPlans, menusView, liveMenuFor, menuLines } = await import(
  "../lib/center/menus.mjs"
);
const { openApp, closeApp } = await import("../lib/center/app.mjs");
const { importLegacy } = await import("../lib/center/import-legacy.mjs");
const { withViewer } = await import("../lib/viewer.mjs");
const { signedInUser } = await import("./helpers/person.mjs");
const { tidyMenu } = await import("../lib/menus.mjs");
const { runChangeover, createLocalAdapter } = await import("../scripts/changeover.mjs");
const { runChangeoverBack } = await import("../scripts/changeover-back.mjs");
const {
  cleanupDir,
  createOldDatabase,
  FIXTURE_NOW,
  tempDir,
} = await import("./changeover-fixture.mjs");

const NUMBER = "+12028675300";
const NOW = Date.UTC(2026, 11, 24, 12, 0, 0);
const ISO = new Date(NOW).toISOString();
const DAY = 86400 * 1000;
const MENU_KEY = `menu:${NUMBER}`;
const VERSION_KEY = (version) => `menuversion:${NUMBER}:${version}`;

const CLEAN = {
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
      words: "for referral coordination",
      when: "later",
      ending: { kind: "line", lineId: "q_referral" },
    },
    {
      digit: "4",
      words: "to request a callback",
      when: "later",
      ending: { kind: "callback", lineId: "q_intake" },
    },
  ],
  silence: { lineId: "q_intake" },
};

function cleanWith(overrides = {}) {
  return { ...JSON.parse(JSON.stringify(CLEAN)), ...overrides };
}

function baseRecords(settings = {}) {
  return captureEngineRecords(
    createCallEngine({
      settings: { autoRing: false, softphone: false, mode: "demo", ...settings },
    }),
  );
}

function act(id, name) {
  return { id, name };
}

async function openMenuCenter(records = baseRecords()) {
  const store = new MemoryStore({ records, version: 1 });
  const center = await openCenter({
    store,
    plans: menuPlans(),
    clock: () => NOW,
  });
  return { store, center };
}

async function submitAndCheckRefusal(center, event, expected) {
  const before = center.read();
  const versionBefore = center.version;
  const turn = await center.submit(event);
  assert.equal(turn.result?.ok, false, JSON.stringify(turn.result));
  if (expected.code) assert.equal(turn.result.code, expected.code, JSON.stringify(turn.result));
  if (expected.error) assert.equal(turn.result.error, expected.error);
  if (expected.problems) {
    assert.equal(Array.isArray(turn.result.problems), true);
    expected.problems(turn.result.problems);
  }
  assert.equal(center.version, versionBefore);
  assert.deepEqual(center.read(), before);
  return turn.result;
}

test("menu plans: every refusal leaves the record, rev and version untouched", async () => {
  const { center } = await openMenuCenter();
  const initial = center.read();
  assert.equal(initial[MENU_KEY], undefined);

  const unknownNumber = "+12028675399";
  for (const event of [
    { type: "menu.saveDraft", number: unknownNumber, rev: 0, content: CLEAN },
    { type: "menu.discardDraft", number: unknownNumber, rev: 0 },
    { type: "menu.publish", number: unknownNumber, rev: 0 },
    { type: "menu.putBack", number: unknownNumber, rev: 0, version: 1 },
  ]) {
    await submitAndCheckRefusal(
      center,
      { ...event, actor: act("p_avery", "Avery Admin") },
      { code: "unknown_number", error: "That phone number is not set up." },
    );
  }

  // No versions yet: putting back any version is refused.
  for (const version of [1, 0, -1, "abc", null, undefined]) {
    await submitAndCheckRefusal(
      center,
      { type: "menu.putBack", number: NUMBER, rev: 0, version, actor: act("p_avery", "Avery Admin") },
      { code: "unknown_version", error: "That version is not there." },
    );
  }

  // A draft with an unsanitary shape is refused and is not deduped.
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
  await submitAndCheckRefusal(
    center,
    {
      type: "menu.saveDraft",
      id: "evt_refused_keys",
      number: NUMBER,
      rev: 0,
      content: tooMany,
      actor: act("p_avery", "Avery Admin"),
    },
    {
      code: "problems",
      problems: (problems) => {
        assert.equal(problems.length, 1);
        assert.equal(problems[0].code, "too_many_keys");
      },
    },
  );
  assert.equal(center.read()["dedupe:evt_refused_keys"], undefined);
  await submitAndCheckRefusal(
    center,
    { type: "menu.saveDraft", number: NUMBER, rev: 0, content: null, actor: act("p_avery", "Avery Admin") },
    {
      code: "problems",
      problems: (problems) => {
        assert.equal(problems.length, 1);
        assert.equal(problems[0].code, "bad_shape");
        assert.equal(problems[0].key, null);
      },
    },
  );

  // A real draft saves, then stale changes from another person are refused.
  const saved = await center.submit({
    type: "menu.saveDraft",
    number: NUMBER,
    rev: 0,
    content: CLEAN,
    actor: act("p_luis", "Luis Ortega"),
  });
  assert.equal(saved.result.ok, true);
  assert.equal(saved.result.rev, 1);
  assert.equal(saved.result.version, 2);
  const staleError = "Luis Ortega changed this menu. Reload to see it.";
  for (const event of [
    { type: "menu.saveDraft", number: NUMBER, rev: 0, content: CLEAN },
    { type: "menu.discardDraft", number: NUMBER, rev: 0 },
    { type: "menu.publish", number: NUMBER, rev: 0 },
    { type: "menu.putBack", number: NUMBER, rev: 0, version: 1 },
    { type: "menu.saveDraft", number: NUMBER, content: CLEAN },
    { type: "menu.saveDraft", number: NUMBER, rev: "nope", content: CLEAN },
  ]) {
    await submitAndCheckRefusal(
      center,
      { ...event, actor: act("p_avery", "Avery Admin") },
      { code: "stale", error: staleError },
    );
  }

  // A draft may be unfinished, but publishing it stops on the menu checks.
  const unfinished = { greeting: "", keys: [], silence: { lineId: "" } };
  const savedUnfinished = await center.submit({
    type: "menu.saveDraft",
    number: NUMBER,
    rev: 1,
    content: unfinished,
    actor: act("p_luis", "Luis Ortega"),
  });
  assert.equal(savedUnfinished.result.ok, true);
  assert.equal(savedUnfinished.result.rev, 2);
  await submitAndCheckRefusal(
    center,
    { type: "menu.publish", number: NUMBER, rev: 2, actor: act("p_luis", "Luis Ortega") },
    {
      code: "problems",
      error: "Fix the problems with this menu first.",
      problems: (problems) => {
        const codes = problems.map((item) => item.code);
        assert.ok(codes.includes("greeting_empty"));
        assert.ok(codes.includes("no_keys"));
        assert.ok(codes.includes("silence_line"));
      },
    },
  );

  // Discarding the draft leaves no draft to discard or publish.
  const discarded = await center.submit({
    type: "menu.discardDraft",
    number: NUMBER,
    rev: 2,
    actor: act("p_luis", "Luis Ortega"),
  });
  assert.equal(discarded.result.ok, true);
  assert.equal(discarded.result.rev, 3);
  await submitAndCheckRefusal(
    center,
    { type: "menu.discardDraft", number: NUMBER, rev: 3, actor: act("p_luis", "Luis Ortega") },
    { code: "no_draft", error: "There is no saved draft to discard." },
  );
  await submitAndCheckRefusal(
    center,
    { type: "menu.publish", number: NUMBER, rev: 3, actor: act("p_luis", "Luis Ortega") },
    { code: "no_draft", error: "Save a draft before publishing." },
  );
  await submitAndCheckRefusal(
    center,
    { type: "menu.putBack", number: NUMBER, rev: 3, version: 1, actor: act("p_luis", "Luis Ortega") },
    { code: "unknown_version", error: "That version is not there." },
  );
});

test("first publish stores version 1 and 2, keeps exactWords when a stored version has them, and menusView shows names and times", async () => {
  const records = baseRecords();
  records[`route:${NUMBER}`] = {
    ...records[`route:${NUMBER}`],
    menu_prompt: "Welcome to Northline. Press 1.",
  };
  const { center } = await openMenuCenter(records);
  const starting = liveMenuFor(center.read(), NUMBER).content;
  assert.equal(starting.exactWords, "Welcome to Northline. Press 1.");

  const saved = await center.submit({
    type: "menu.saveDraft",
    number: NUMBER,
    rev: 0,
    content: { ...CLEAN, exactWords: "This must be dropped from a draft." },
    actor: act("p_luis", "Luis Ortega"),
  });
  assert.equal(saved.result.ok, true);
  assert.equal(saved.result.rev, 1);
  assert.equal(saved.result.version, 2);
  const storedAfterSave = center.read();
  assert.deepEqual(storedAfterSave[MENU_KEY], {
    number: NUMBER,
    rev: 1,
    live: null,
    draft: {
      content: tidyMenu(CLEAN),
      by: act("p_luis", "Luis Ortega"),
      at: ISO,
    },
  });
  assert.equal("exactWords" in storedAfterSave[MENU_KEY].draft.content, false);

  const beforeView = menusView(storedAfterSave, { canEdit: true });
  assert.equal(beforeView.canEdit, true);
  assert.equal(Array.isArray(beforeView.lines), true);
  assert.deepEqual(beforeView.lines.map((line) => line.id), ["q_intake", "q_referral", "q_triage"]);
  for (const line of beforeView.lines) {
    assert.deepEqual(Object.keys(line).sort(), ["afterHoursMessage", "hasStaff", "id", "name"]);
  }
  assert.equal(beforeView.numbers.length, 1);
  assert.deepEqual(beforeView.numbers[0], {
    number: NUMBER,
    label: "Contact center main line",
    rev: 1,
    live: {
      version: null,
      content: starting,
      by: null,
      at: null,
      starting: true,
      problems: [],
      fallback: false,
    },
    draft: {
      content: tidyMenu(CLEAN),
      by: "Luis Ortega",
      at: ISO,
    },
    versions: [],
  });

  const published = await center.submit({
    type: "menu.publish",
    number: NUMBER,
    rev: 1,
    actor: act("p_avery", "Avery Admin"),
  });
  assert.deepEqual(published.result, { ok: true, number: NUMBER, rev: 2, version: 2 });
  const afterPublish = center.read();
  assert.deepEqual(afterPublish[VERSION_KEY(1)], {
    version: 1,
    content: starting,
    by: null,
    at: ISO,
    from: null,
  });
  assert.deepEqual(afterPublish[VERSION_KEY(2)], {
    version: 2,
    content: tidyMenu(CLEAN),
    by: act("p_avery", "Avery Admin"),
    at: ISO,
    from: null,
  });
  assert.deepEqual(afterPublish[MENU_KEY], {
    number: NUMBER,
    rev: 2,
    live: {
      version: 2,
      content: tidyMenu(CLEAN),
      by: act("p_avery", "Avery Admin"),
      at: ISO,
    },
    draft: null,
  });
  const afterView = menusView(afterPublish, { canEdit: false });
  assert.equal(afterView.canEdit, false);
  const numberView = afterView.numbers[0];
  assert.equal(numberView.rev, 2);
  assert.deepEqual(numberView.live, {
    version: 2,
    content: tidyMenu(CLEAN),
    by: "Avery Admin",
    at: ISO,
    starting: false,
    problems: [],
    fallback: false,
  });
  assert.equal(numberView.draft, null);
  assert.deepEqual(numberView.versions, [
    {
      version: 2,
      content: tidyMenu(CLEAN),
      by: "Avery Admin",
      at: ISO,
      from: null,
    },
    {
      version: 1,
      content: starting,
      by: null,
      at: ISO,
      from: null,
    },
  ]);

  // Putting back version 1 keeps the old typed prompt; version 2 has none.
  const putBackOne = await center.submit({
    type: "menu.putBack",
    number: NUMBER,
    rev: 2,
    version: 1,
    actor: act("p_luis", "Luis Ortega"),
  });
  assert.deepEqual(putBackOne.result, {
    ok: true,
    number: NUMBER,
    rev: 3,
    version: 3,
    from: 1,
  });
  const expectedRestored = {
    ...tidyMenu(starting),
    exactWords: "Welcome to Northline. Press 1.",
  };
  assert.equal(expectedRestored.exactWords, "Welcome to Northline. Press 1.");
  const afterPutBackOne = center.read();
  assert.deepEqual(afterPutBackOne[VERSION_KEY(3)], {
    version: 3,
    content: expectedRestored,
    by: act("p_luis", "Luis Ortega"),
    at: ISO,
    from: 1,
  });
  assert.deepEqual(afterPutBackOne[MENU_KEY].live.content, expectedRestored);
  assert.deepEqual(
    menusView(afterPutBackOne).numbers[0].versions.map((item) => [item.version, item.by, item.from]),
    [
      [3, "Luis Ortega", 1],
      [2, "Avery Admin", null],
      [1, null, null],
    ],
  );

  const putBackTwo = await center.submit({
    type: "menu.putBack",
    number: NUMBER,
    rev: 3,
    version: 2,
    actor: act("p_avery", "Avery Admin"),
  });
  assert.equal(putBackTwo.result.ok, true);
  assert.equal(putBackTwo.result.version, 4);
  assert.equal(putBackTwo.result.from, 2);
  const afterPutBackTwo = center.read();
  assert.equal("exactWords" in afterPutBackTwo[VERSION_KEY(4)].content, false);
  assert.deepEqual(afterPutBackTwo[VERSION_KEY(4)].content, tidyMenu(CLEAN));
  assert.equal(afterPutBackTwo[MENU_KEY].live.version, 4);

  // Version 3 was itself put back from version 1, so putting it back again
  // keeps the old typed prompt callers heard when version 3 was live.
  const putBackThree = await center.submit({
    type: "menu.putBack",
    number: NUMBER,
    rev: 4,
    version: 3,
    actor: act("p_luis", "Luis Ortega"),
  });
  assert.equal(putBackThree.result.ok, true);
  assert.equal(putBackThree.result.version, 5);
  assert.equal(putBackThree.result.from, 3);
  const afterPutBackThree = center.read();
  assert.deepEqual(afterPutBackThree[VERSION_KEY(5)].content, expectedRestored);
  assert.equal(afterPutBackThree[VERSION_KEY(5)].from, 3);
  assert.deepEqual(afterPutBackThree[MENU_KEY].live.content, expectedRestored);
  assert.equal(afterPutBackThree[MENU_KEY].live.content.exactWords, "Welcome to Northline. Press 1.");

  // Drafts never carry exactWords, even when the saved draft was typed with it.
  const afterDraftAgain = await center.submit({
    type: "menu.saveDraft",
    number: NUMBER,
    rev: 5,
    content: { ...CLEAN, exactWords: "Draft prompt must not be stored." },
    actor: act("p_avery", "Avery Admin"),
  });
  assert.equal(afterDraftAgain.result.ok, true);
  assert.equal(afterDraftAgain.result.version, 6);
  const draftRecord = center.read()[MENU_KEY].draft;
  assert.equal("exactWords" in draftRecord.content, false);
  assert.deepEqual(draftRecord.content, tidyMenu(CLEAN));
});

test("menusView lists numbers sorted and builds the starting menu for numbers without saved records", () => {
  const records = baseRecords();
  records["route:+13125550100"] = {
    ...records[`route:${NUMBER}`],
    phone_number: "+13125550100",
    label: "Second line",
    menu_prompt: null,
    queue_map: { "1": "q_intake" },
    default_queue: "q_intake",
  };
  const view = menusView(records, { canEdit: false });
  assert.equal(view.canEdit, false);
  assert.deepEqual(
    view.numbers.map((item) => item.number),
    [NUMBER, "+13125550100"],
  );
  assert.equal(view.numbers[0].label, "Contact center main line");
  const second = view.numbers[1];
  assert.equal(second.label, "Second line");
  assert.equal(second.rev, 0);
  assert.equal(second.live.starting, true);
  assert.equal(second.live.version, null);
  assert.equal(second.live.content.greeting, "Thank you for calling Contact Center.");
  assert.deepEqual(
    second.live.content.keys.map((key) => key.digit),
    ["1", "4"],
  );
  assert.equal(second.live.content.silence.lineId, "q_intake");
  assert.equal(second.draft, null);
  assert.deepEqual(second.versions, []);
});

test("a line removed between draft and publish stops the publish and keeps the draft", async () => {
  const { store, center } = await openMenuCenter();
  const saved = await center.submit({
    type: "menu.saveDraft",
    number: NUMBER,
    rev: 0,
    content: CLEAN,
    actor: act("p_luis", "Luis Ortega"),
  });
  assert.equal(saved.result.ok, true);
  await store.commit({ "queue:q_referral": null }, { expectedVersion: center.version });
  await center.resync();
  const result = await submitAndCheckRefusal(
    center,
    { type: "menu.publish", number: NUMBER, rev: 1, actor: act("p_avery", "Avery Admin") },
    {
      code: "problems",
      error: "Fix the problems with this menu first.",
      problems: (problems) => {
        assert.equal(
          problems.some((item) => item.code === "line_unknown" && item.key === "2"),
          true,
        );
      },
    },
  );
  assert.equal(result.ok, false);
  const records = center.read();
  assert.equal(records[MENU_KEY].rev, 1);
  assert.equal(records[MENU_KEY].draft.content.greeting, CLEAN.greeting);
  assert.equal(records[MENU_KEY].live, null);
  assert.equal(records[VERSION_KEY(1)], undefined);
  assert.equal(records[VERSION_KEY(2)], undefined);
});

test("putBack stopped by problems changes nothing, and live with problems falls back for callers", async () => {
  const { store, center } = await openMenuCenter();
  await center.submit({
    type: "menu.saveDraft",
    number: NUMBER,
    rev: 0,
    content: CLEAN,
    actor: act("p_luis", "Luis Ortega"),
  });
  const published = await center.submit({
    type: "menu.publish",
    number: NUMBER,
    rev: 1,
    actor: act("p_avery", "Avery Admin"),
  });
  assert.equal(published.result.ok, true);
  assert.equal(published.result.version, 2);

  await store.commit({ "queue:q_referral": null }, { expectedVersion: center.version });
  await center.resync();

  const stored = center.read();
  const view = menusView(stored, { canEdit: true });
  const liveView = view.numbers[0].live;
  assert.equal(liveView.version, 2);
  assert.deepEqual(liveView.content, tidyMenu(CLEAN));
  assert.equal(liveView.fallback, true);
  assert.equal(liveView.starting, false);
  assert.equal(liveView.problems.some((item) => item.code === "line_unknown" && item.key === "2"), true);
  const fallback = liveMenuFor(stored, NUMBER);
  assert.equal(fallback.fallback, true);
  assert.equal(fallback.version, null);
  assert.equal(fallback.content.exactWords, undefined);
  assert.equal(fallback.content.greeting, "Thank you for calling Contact Center.");

  await submitAndCheckRefusal(
    center,
    { type: "menu.putBack", number: NUMBER, rev: 2, version: 2, actor: act("p_luis", "Luis Ortega") },
    {
      code: "problems",
      error: "Fix the problems with this menu first.",
      problems: (problems) => {
        assert.equal(
          problems.some((item) => item.code === "line_unknown" && item.key === "2"),
          true,
        );
      },
    },
  );
  assert.deepEqual(center.read(), stored);
  assert.equal(center.read()[VERSION_KEY(3)], undefined);
});

test("version history keeps the newest 50 versions and always keeps version 1", async () => {
  const { center } = await openMenuCenter();
  let rev = 0;
  const saveAndPublish = async (actor) => {
    const draftTurn = await center.submit({
      type: "menu.saveDraft",
      number: NUMBER,
      rev,
      content: CLEAN,
      actor,
    });
    assert.equal(draftTurn.result.ok, true);
    rev += 1;
    const publishTurn = await center.submit({
      type: "menu.publish",
      number: NUMBER,
      rev,
      actor,
    });
    assert.equal(publishTurn.result.ok, true);
    rev += 1;
    return publishTurn.result.version;
  };

  const avery = act("p_avery", "Avery Admin");
  const luis = act("p_luis", "Luis Ortega");
  assert.equal(await saveAndPublish(avery), 2);
  for (let target = 3; target <= 52; target += 1) {
    assert.equal(await saveAndPublish(target % 2 === 0 ? luis : avery), target);
  }
  const records = center.read();
  const storedVersions = Object.keys(records)
    .filter((key) => key.startsWith(`menuversion:${NUMBER}:`))
    .map((key) => records[key].version)
    .sort((a, b) => a - b);
  assert.equal(storedVersions.length, 51);
  assert.equal(storedVersions[0], 1);
  assert.equal(storedVersions.includes(2), false);
  assert.deepEqual(storedVersions.slice(1), Array.from({ length: 50 }, (_, index) => index + 3));
  assert.equal(records[MENU_KEY].live.version, 52);
  const view = menusView(records);
  assert.deepEqual(
    view.numbers[0].versions.map((item) => item.version),
    [...Array.from({ length: 50 }, (_, index) => 52 - index), 1],
  );

  await submitAndCheckRefusal(
    center,
    { type: "menu.putBack", number: NUMBER, rev, version: 2, actor: avery },
    { code: "unknown_version", error: "That version is not there." },
  );
  const putBackOne = await center.submit({
    type: "menu.putBack",
    number: NUMBER,
    rev,
    version: 1,
    actor: avery,
  });
  assert.equal(putBackOne.result.ok, true);
  assert.equal(putBackOne.result.version, 53);
  const after = center.read();
  assert.ok(after[VERSION_KEY(1)]);
  assert.equal(after[VERSION_KEY(3)], undefined);
  assert.ok(after[VERSION_KEY(53)]);
  assert.equal(after[MENU_KEY].live.version, 53);
});

test("the same event id twice saves and publishes once", async () => {
  const { center } = await openMenuCenter();
  const saveEvent = {
    type: "menu.saveDraft",
    id: "evt_save_once",
    number: NUMBER,
    rev: 0,
    content: CLEAN,
    actor: act("p_luis", "Luis Ortega"),
  };
  const firstSave = await center.submit(saveEvent);
  assert.equal(firstSave.result.ok, true);
  assert.equal(firstSave.duplicate, false);
  const afterSave = center.read();
  const secondSave = await center.submit(saveEvent);
  assert.equal(secondSave.duplicate, true);
  assert.deepEqual(secondSave.result, firstSave.result);
  assert.equal(secondSave.version, firstSave.version);
  assert.deepEqual(center.read(), afterSave);

  const publishEvent = {
    type: "menu.publish",
    id: "evt_publish_once",
    number: NUMBER,
    rev: 1,
    actor: act("p_avery", "Avery Admin"),
  };
  const firstPublish = await center.submit(publishEvent);
  assert.equal(firstPublish.result.ok, true);
  assert.equal(firstPublish.result.version, 2);
  assert.equal(firstPublish.duplicate, false);
  const afterPublish = center.read();
  assert.equal(afterPublish[MENU_KEY].rev, 2);
  assert.equal(afterPublish[MENU_KEY].live.version, 2);
  assert.ok(afterPublish[VERSION_KEY(1)]);
  assert.ok(afterPublish[VERSION_KEY(2)]);
  assert.ok(afterPublish["dedupe:evt_publish_once"]);

  const secondPublish = await center.submit(publishEvent);
  assert.equal(secondPublish.duplicate, true);
  assert.deepEqual(secondPublish.result, firstPublish.result);
  assert.equal(secondPublish.version, firstPublish.version);
  assert.deepEqual(center.read(), afterPublish);
  assert.equal(afterPublish[VERSION_KEY(3)], undefined);
  assert.equal(center.read()[MENU_KEY].rev, 2);
});

test("two people publishing at once: one wins, the other is stale, and the published draft text stays", async () => {
  const { center } = await openMenuCenter();
  const saved = await center.submit({
    type: "menu.saveDraft",
    number: NUMBER,
    rev: 0,
    content: cleanWith({ greeting: "Thank you for calling the saved draft." }),
    actor: act("p_luis", "Luis Ortega"),
  });
  assert.equal(saved.result.ok, true);
  const versionBefore = center.version;
  const avery = { type: "menu.publish", number: NUMBER, rev: 1, actor: act("p_avery", "Avery Admin") };
  const luis = { type: "menu.publish", number: NUMBER, rev: 1, actor: act("p_luis", "Luis Ortega") };
  const [first, second] = await Promise.all([center.submit(avery), center.submit(luis)]);
  assert.equal(first.result.ok, true);
  assert.equal(first.result.version, 2);
  assert.equal(second.result.ok, false);
  assert.equal(second.result.code, "stale");
  assert.equal(second.result.error, "Avery Admin changed this menu. Reload to see it.");
  assert.equal(center.version, versionBefore + 1);
  const records = center.read();
  assert.equal(records[MENU_KEY].rev, 2);
  assert.equal(records[MENU_KEY].live.version, 2);
  assert.equal(records[MENU_KEY].live.by.name, "Avery Admin");
  assert.equal(records[MENU_KEY].live.content.greeting, "Thank you for calling the saved draft.");
  assert.deepEqual(records[VERSION_KEY(2)].content, records[MENU_KEY].live.content);
  assert.equal(records[VERSION_KEY(3)], undefined);

  // A concurrent draft-save race keeps the winner's text and uses it on publish.
  const { center: draftCenter } = await openMenuCenter();
  const firstDraft = {
    type: "menu.saveDraft",
    number: NUMBER,
    rev: 0,
    content: cleanWith({ greeting: "Thank you for calling the winner." }),
    actor: act("p_avery", "Avery Admin"),
  };
  const secondDraft = {
    type: "menu.saveDraft",
    number: NUMBER,
    rev: 0,
    content: cleanWith({ greeting: "Thank you for calling the loser." }),
    actor: act("p_luis", "Luis Ortega"),
  };
  const [won, lost] = await Promise.all([
    draftCenter.submit(firstDraft),
    draftCenter.submit(secondDraft),
  ]);
  assert.equal(won.result.ok, true);
  assert.equal(lost.result.ok, false);
  assert.equal(lost.result.code, "stale");
  assert.equal(lost.result.error, "Avery Admin changed this menu. Reload to see it.");
  const draftRecords = draftCenter.read();
  assert.equal(draftRecords[MENU_KEY].draft.content.greeting, "Thank you for calling the winner.");
  assert.equal(draftRecords[MENU_KEY].draft.by.name, "Avery Admin");
  assert.equal(JSON.stringify(draftRecords).includes("Thank you for calling the loser."), false);
  const published = await draftCenter.submit({
    type: "menu.publish",
    number: NUMBER,
    rev: 1,
    actor: act("p_luis", "Luis Ortega"),
  });
  assert.equal(published.result.ok, true);
  assert.equal(published.result.version, 2);
  const liveContent = draftCenter.read()[MENU_KEY].live.content;
  assert.equal(liveContent.greeting, "Thank you for calling the winner.");
  assert.deepEqual(draftCenter.read()[VERSION_KEY(2)].content, liveContent);
});

function cleanEnv() {
  const env = { ...process.env };
  for (const key of [
    "TELNYX_API_KEY",
    "TELNYX_PUBLIC_KEY",
    "TELNYX_FAX_APPLICATION_ID",
    "TELNYX_MESSAGING_PROFILE_ID",
  ]) {
    delete env[key];
  }
  return env;
}

class FakeActorStorage {
  constructor(initial = {}) {
    this.map = new Map(Object.entries(initial));
  }
  async get(key) {
    return this.map.get(key);
  }
  async put(key, value) {
    this.map.set(key, value);
  }
  async delete(key) {
    return this.map.delete(key);
  }
  async list({ prefix = "", startAfter, limit = 1000 } = {}) {
    const keys = [...this.map.keys()]
      .filter((key) => key.startsWith(prefix) && (startAfter === undefined || key > startAfter))
      .sort()
      .slice(0, limit);
    return new Map(keys.map((key) => [key, this.map.get(key)]));
  }
  async transaction(fn) {
    const snapshot = new Map(this.map);
    const txn = {
      get: async (key) => this.map.get(key),
      put: async (key, value) => this.map.set(key, value),
      delete: async (key) => this.map.delete(key),
      list: async (options) => this.list(options),
    };
    try {
      return await fn(txn);
    } catch (error) {
      this.map = snapshot;
      throw error;
    }
  }
}

async function resetSqliteTables() {
  for (const table of [
    "center_records",
    "audit_log",
    "auth_sessions",
    "login_attempts",
    "users",
  ]) {
    await sql(`delete from ${table}`).catch(() => {});
  }
  await sql("insert or ignore into center_version (id, version) values ('main', 0)");
  await sql("update center_version set version = 0 where id = 'main'");
}

test("records proof: published menu and versions survive an app restart on SQLite", async () => {
  await resetSqliteTables();
  try {
    await new SqliteStore().commit(baseRecords(), { expectedVersion: 0 });
    const app = await openApp({ store: new SqliteStore(), clock: () => NOW, start: false });
    const admin = await signedInUser({
      username: "menu.restart.admin",
      displayName: "Avery Admin",
      role: "admin",
      staffId: null,
    });
    const send = (event) =>
      app.submit({
        ...withViewer(admin.viewer, event),
        actor: { id: admin.id, name: admin.viewer.name },
      });
    const saved = await send({
      type: "menu.saveDraft",
      number: NUMBER,
      rev: 0,
      content: CLEAN,
    });
    assert.equal(saved.result.ok, true, JSON.stringify(saved.result));
    const published = await send({ type: "menu.publish", number: NUMBER, rev: 1 });
    assert.equal(published.result.ok, true, JSON.stringify(published.result));
    assert.equal(published.result.version, 2);
    const before = app.center.read();
    assert.equal(before[MENU_KEY].live.version, 2);
    assert.equal(before[MENU_KEY].live.by.name, "Avery Admin");
    assert.ok(before[VERSION_KEY(1)]);
    assert.ok(before[VERSION_KEY(2)]);
    const version = app.version;
    await closeApp();

    const again = await openApp({ store: new SqliteStore(), clock: () => NOW, start: false });
    const after = again.center.read();
    assert.equal(again.version, version);
    assert.deepEqual(after[MENU_KEY], before[MENU_KEY]);
    assert.deepEqual(after[VERSION_KEY(1)], before[VERSION_KEY(1)]);
    assert.deepEqual(after[VERSION_KEY(2)], before[VERSION_KEY(2)]);
    await closeApp();
  } finally {
    await closeApp();
    await resetSqliteTables();
  }
});

test("records proof: pruning version 2 at the 52nd publish deletes its record after a SQLite restart", async () => {
  await resetSqliteTables();
  try {
    await new SqliteStore().commit(baseRecords(), { expectedVersion: 0 });
    const app = await openApp({ store: new SqliteStore(), clock: () => NOW, start: false });
    const admin = await signedInUser({
      username: "menu.prune.restart.admin",
      displayName: "Prune Admin",
      role: "admin",
      staffId: null,
    });
    const send = (event) =>
      app.submit({
        ...withViewer(admin.viewer, event),
        actor: { id: admin.id, name: admin.viewer.name },
      });
    let rev = 0;
    let lastVersion = null;
    for (let target = 2; target <= 52; target += 1) {
      const saved = await send({
        type: "menu.saveDraft",
        number: NUMBER,
        rev,
        content: {
          ...CLEAN,
          greeting: `Thank you for calling Prune Clinic ${target}.`,
        },
      });
      assert.equal(saved.result.ok, true, JSON.stringify(saved.result));
      rev += 1;
      const published = await send({ type: "menu.publish", number: NUMBER, rev });
      assert.equal(published.result.ok, true, JSON.stringify(published.result));
      assert.equal(published.result.version, target);
      rev += 1;
      lastVersion = published.result.version;
    }
    assert.equal(lastVersion, 52);
    const before = app.center.read();
    assert.equal(before[MENU_KEY].live.version, 52);
    assert.equal(before[VERSION_KEY(1)] !== undefined, true);
    assert.equal(before[VERSION_KEY(2)], undefined);
    assert.equal(before[VERSION_KEY(3)] !== undefined, true);
    assert.equal(before[VERSION_KEY(52)] !== undefined, true);
    assert.equal(
      Object.keys(before).filter((key) => key.startsWith(`menuversion:${NUMBER}:`)).length,
      51,
    );
    await closeApp();

    const loaded = await new SqliteStore().load();
    assert.equal(loaded.records[VERSION_KEY(2)], undefined);
    assert.equal(loaded.records[VERSION_KEY(1)] !== undefined, true);
    assert.equal(loaded.records[VERSION_KEY(3)] !== undefined, true);
    assert.equal(loaded.records[VERSION_KEY(52)] !== undefined, true);
    assert.equal(loaded.records[MENU_KEY].live.version, 52);

    const again = await openApp({ store: new SqliteStore(), clock: () => NOW, start: false });
    const after = again.center.read();
    assert.equal(after[MENU_KEY].live.version, 52);
    assert.equal(after[VERSION_KEY(2)], undefined);
    assert.equal(after[VERSION_KEY(1)] !== undefined, true);
    assert.equal(after[VERSION_KEY(3)] !== undefined, true);
    assert.equal(after[VERSION_KEY(52)] !== undefined, true);
    assert.deepEqual(after[MENU_KEY], before[MENU_KEY]);
    await closeApp();
  } finally {
    await closeApp();
    await resetSqliteTables();
  }
});

test("records proof: MemoryStore, SQLite store and actor store all restore menu records exactly", async () => {
  const changes = {
    [MENU_KEY]: {
      number: NUMBER,
      rev: 2,
      live: {
        version: 2,
        content: tidyMenu(CLEAN),
        by: act("p_avery", "Avery Admin"),
        at: ISO,
      },
      draft: null,
    },
    [VERSION_KEY(1)]: {
      version: 1,
      content: {
        greeting: "Thank you for calling Contact Center.",
        keys: [
          {
            digit: "1",
            words: "to speak with someone",
            when: "first",
            ending: { kind: "line", lineId: "q_intake" },
          },
        ],
        silence: { lineId: "q_intake" },
      },
      by: null,
      at: ISO,
      from: null,
    },
    [VERSION_KEY(2)]: {
      version: 2,
      content: tidyMenu(CLEAN),
      by: act("p_avery", "Avery Admin"),
      at: ISO,
      from: null,
    },
  };

  const memory = new MemoryStore();
  await memory.commit(changes, { expectedVersion: 0 });
  const loadedMemory = await memory.load();
  assert.equal(loadedMemory.version, 1);
  for (const [key, value] of Object.entries(changes)) {
    assert.deepEqual(loadedMemory.records[key], value);
  }
  const restoredMemory = new MemoryStore({
    records: loadedMemory.records,
    version: loadedMemory.version,
  });
  assert.deepEqual(await restoredMemory.load(), loadedMemory);

  await resetSqliteTables();
  try {
    const sqlite = new SqliteStore();
    await sqlite.commit(changes, { expectedVersion: 0 });
    const loadedSqlite = await new SqliteStore().load();
    assert.equal(loadedSqlite.version, 1);
    for (const [key, value] of Object.entries(changes)) {
      assert.deepEqual(loadedSqlite.records[key], value);
    }
  } finally {
    await resetSqliteTables();
  }

  const storage = new FakeActorStorage();
  const actorStore = new ActorStore({ storage });
  await actorStore.commit(changes, { expectedVersion: 0 });
  const loadedActor = await new ActorStore({ storage }).load();
  assert.equal(loadedActor.version, 1);
  for (const [key, value] of Object.entries(changes)) {
    assert.deepEqual(loadedActor.records[key], value);
  }
});

test("records proof: import-legacy has no menu keys and bootstrap never overwrites saved menus", async () => {
  const dir = tempDir();
  const path = join(dir, "menus-import.sqlite");
  try {
    createOldDatabase(path);
    const adapter = createLocalAdapter(path, {});
    let imported;
    try {
      imported = await importLegacy(FIXTURE_NOW, {
        batch: (statements) => adapter.batch(statements),
        env: cleanEnv(),
      });
    } finally {
      await adapter.close();
    }
    assert.ok(Object.keys(imported).length > 0);
    const importedKeys = Object.keys(imported);
    assert.equal(
      importedKeys.some((key) => key.startsWith("menu:") || key.startsWith("menuversion:")),
      false,
    );

    // Importing legacy data into an empty Center adds no menu keys.
    const emptyCenter = await openCenter({
      store: new MemoryStore(),
      plans: appPlans(),
      clock: () => NOW,
    });
    const boot = await emptyCenter.submit({
      type: "app.bootstrap",
      internal: true,
      records: imported,
    });
    assert.equal(boot.result.imported, true);
    assert.equal(
      Object.keys(emptyCenter.read()).some(
        (key) => key.startsWith("menu:") || key.startsWith("menuversion:"),
      ),
      false,
    );

    // Existing menu records make bootstrap a no-op; they are left untouched.
    const existing = {
      [MENU_KEY]: {
        number: NUMBER,
        rev: 1,
        live: null,
        draft: {
          content: tidyMenu(CLEAN),
          by: act("p_luis", "Luis Ortega"),
          at: ISO,
        },
      },
      [VERSION_KEY(1)]: {
        version: 1,
        content: tidyMenu(CLEAN),
        by: null,
        at: ISO,
        from: null,
      },
    };
    const keptCenter = await openCenter({
      store: new MemoryStore({ records: existing }),
      plans: appPlans(),
      clock: () => NOW,
    });
    const secondBoot = await keptCenter.submit({
      type: "app.bootstrap",
      internal: true,
      records: imported,
    });
    assert.equal(secondBoot.result.imported, false);
    assert.deepEqual(keptCenter.read(), existing);
  } finally {
    cleanupDir(dir);
  }
});

test("records proof: Center prune removes old rows and leaves menu and version records alone", async () => {
  const records = baseRecords();
  records[MENU_KEY] = {
    number: NUMBER,
    rev: 1,
    live: null,
    draft: {
      content: tidyMenu(CLEAN),
      by: act("p_luis", "Luis Ortega"),
      at: ISO,
    },
  };
  records[VERSION_KEY(1)] = {
    version: 1,
    content: tidyMenu(CLEAN),
    by: null,
    at: ISO,
    from: null,
  };
  records["dedupe:expired"] = { at: NOW - 1000, expiresAt: NOW - 1, result: null };
  records["dedupe:fresh"] = { at: NOW, expiresAt: NOW + 60_000, result: null };
  records["cmd:done"] = {
    id: "cmd_done",
    kind: "command",
    phase: "sent",
    params: { type: "hangup" },
  };
  records["session:old"] = {
    id: "old",
    user_id: "p_old",
    revoked_at: new Date(NOW - 2 * DAY).toISOString(),
    expires_at: new Date(NOW + DAY).toISOString(),
  };
  const store = new MemoryStore({ records, version: 1 });
  const center = await openCenter({ store, plans: menuPlans(), clock: () => NOW });
  const freshBefore = JSON.parse(JSON.stringify(center.read()["dedupe:fresh"]));
  const versionBefore = JSON.parse(JSON.stringify(center.read()[VERSION_KEY(1)]));
  const turn = await center.submit({
    type: "menu.saveDraft",
    number: NUMBER,
    rev: 1,
    content: cleanWith({ greeting: "Thank you for calling the pruned turn." }),
    actor: act("p_avery", "Avery Admin"),
  });
  assert.equal(turn.result.ok, true);
  const after = center.read();
  assert.equal(after["dedupe:expired"], undefined);
  assert.deepEqual(after["dedupe:fresh"], freshBefore);
  assert.equal(after["cmd:done"], undefined);
  assert.equal(after["session:old"], undefined);
  assert.deepEqual(after[VERSION_KEY(1)], versionBefore);
  assert.equal(after[MENU_KEY].rev, 2);
  assert.equal(after[MENU_KEY].draft.content.greeting, "Thank you for calling the pruned turn.");
});

test("records proof: changeover-back writes old tables and leaves menu and version rows untouched", async () => {
  const dir = tempDir();
  const path = join(dir, "menus-back.sqlite");
  const asOf = new Date(FIXTURE_NOW).toISOString();
  try {
    createOldDatabase(path);
    const adapter = createLocalAdapter(path, {});
    try {
      const applied = await runChangeover({ adapter, apply: true, asOf });
      assert.equal(applied.ok, true);
      const menuRecord = {
        number: NUMBER,
        rev: 2,
        live: {
          version: 2,
          content: tidyMenu(CLEAN),
          by: act("p_avery", "Avery Admin"),
          at: ISO,
        },
        draft: null,
      };
      const versionRecord = {
        version: 1,
        content: tidyMenu(CLEAN),
        by: null,
        at: ISO,
        from: null,
      };
      const callbackRecord = {
        id: "cb_menu_back",
        phone: "+14155550188",
        name: "Menu Callback",
        reason: "Made-up callback added after changeover",
        status: "pending",
        queue_id: "q_intake",
        skill: "intake",
        created_at: ISO,
        updated_at: ISO,
      };
      await adapter.batch([
        {
          sql: "insert into center_records (key, value, updated_at) values (?, ?, now())",
          params: [MENU_KEY, JSON.stringify(menuRecord)],
        },
        {
          sql: "insert into center_records (key, value, updated_at) values (?, ?, now())",
          params: [VERSION_KEY(1), JSON.stringify(versionRecord)],
        },
        {
          sql: "insert into center_records (key, value, updated_at) values ('callback:cb_menu_back', ?, now())",
          params: [JSON.stringify(callbackRecord)],
        },
      ]);
      const centerBefore = await adapter.query(
        "select key, value, updated_at from center_records order by key",
        [],
      );

      const dry = await runChangeoverBack({ adapter, apply: false });
      assert.equal(dry.dryRun, true);
      assert.equal(dry.changed, true);
      assert.equal(dry.counts.callbacks.center, 3);

      const back = await runChangeoverBack({ adapter, apply: true });
      assert.equal(back.ok, true);
      assert.equal(back.changed, true);
      assert.deepEqual(
        await adapter.query(
          "select key, value, updated_at from center_records order by key",
          [],
        ),
        centerBefore,
      );
      const oldCallbacks = await adapter.query(
        "select id from runtime_callbacks order by id",
        [],
      );
      assert.ok(oldCallbacks.some((row) => row.id === "cb_menu_back"));
      const oldRoutes = await adapter.query(
        "select phone_number, menu_prompt from number_routes order by phone_number",
        [],
      );
      assert.equal(oldRoutes.length, 1);
      assert.equal(oldRoutes[0].phone_number, NUMBER);
      assert.equal(
        (await adapter.query("select name from sqlite_master where name like 'menu%'", [])).length,
        0,
      );

      const again = await runChangeoverBack({ adapter, apply: true });
      assert.equal(again.noOp, true);
      assert.deepEqual(
        await adapter.query(
          "select key, value, updated_at from center_records order by key",
          [],
        ),
        centerBefore,
      );
    } finally {
      await adapter.close();
    }
  } finally {
    cleanupDir(dir);
  }
});

test("records proof: app.read and state answers never include menu keys or menu text", async () => {
  await resetSqliteTables();
  const app = await openApp({
    store: new MemoryStore({ records: baseRecords(), version: 1 }),
    clock: () => NOW,
    start: false,
  });
  try {
    const admin = await signedInUser({
      username: "menu.reads.admin",
      displayName: "Avery Admin",
      role: "admin",
      staffId: null,
    });
    const sentinel = cleanWith({
      greeting: "SENTINEL_GREETING_MENU_STORE",
      keys: [
        {
          digit: "1",
          words: "SENTINEL_WORDS_MENU_STORE",
          when: "first",
          ending: { kind: "line", lineId: "q_intake" },
        },
        {
          digit: "9",
          words: "",
          when: "silent",
          ending: { kind: "message", text: "SENTINEL_MESSAGE_MENU_STORE" },
        },
      ],
      silence: { lineId: "q_intake" },
    });
    const send = (event) =>
      app.submit({
        ...withViewer(admin.viewer, event),
        actor: { id: admin.id, name: admin.viewer.name },
      });
    const saved = await send({
      type: "menu.saveDraft",
      number: NUMBER,
      rev: 0,
      content: sentinel,
    });
    assert.equal(saved.result.ok, true, JSON.stringify(saved.result));
    const published = await send({ type: "menu.publish", number: NUMBER, rev: 1 });
    assert.equal(published.result.ok, true, JSON.stringify(published.result));

    const records = app.center.read();
    assert.ok(records[MENU_KEY]);
    assert.ok(records[VERSION_KEY(1)]);
    assert.ok(records[VERSION_KEY(2)]);
    assert.equal(JSON.stringify(records).includes("SENTINEL_GREETING_MENU_STORE"), true);

    const reads = [
      app.read({ role: "admin" }),
      app.read({ role: "admin" }, { light: true }),
      app.read({ role: "supervisor" }),
      app.read({ role: "supervisor" }, { light: true }),
      app.read({ role: "agent", agentId: "agt_maya" }),
      await app.ask("state", { viewer: admin.viewer }),
      await app.ask("state", { viewer: admin.viewer, light: true }),
    ];
    for (const value of reads) {
      const text = JSON.stringify(value);
      for (const needle of [
        "menu:",
        "menuversion:",
        "SENTINEL_GREETING_MENU_STORE",
        "SENTINEL_WORDS_MENU_STORE",
        "SENTINEL_MESSAGE_MENU_STORE",
      ]) {
        assert.equal(text.includes(needle), false, `read leaked ${needle}`);
      }
    }
    assert.deepEqual(
      menuLines(records).map((line) => line.id),
      ["q_intake", "q_referral", "q_triage"],
    );
  } finally {
    await closeApp();
    await resetSqliteTables();
  }
});
