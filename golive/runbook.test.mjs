import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";

const RUNBOOK = readFileSync("golive/RUNBOOK.md", "utf8");
const COPY_SETUP = readFileSync("golive/copy/SETUP.md", "utf8");
const ONE_PAGE = readFileSync("golive/RELEASE-ONE-PAGE.md", "utf8");
const HANDOVER = readFileSync("golive/HANDOVER.md", "utf8");
const EDGE_PATH =
  "telnyx-edge";
const EDGE_LINE = `EDGE=${EDGE_PATH}`;
const SITE_EDGE_PATH = "telnyx-edge";
const SITE_EDGE_LINE = `SITE_EDGE=${SITE_EDGE_PATH}`;
const LIVE_DB = "00000000-0000-4000-8000-000000000003";

function section(markdown, name) {
  const marker = `## ${name}\n`;
  const start = markdown.indexOf(marker);
  assert.ok(start >= 0, `section ${name} exists`);
  const body = markdown.slice(start + marker.length);
  const next = body.indexOf("\n## ");
  return next >= 0 ? body.slice(0, next) : body;
}

function numberedItems(text) {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

test("runbook and copy setup leave out the QUIET test line", () => {
  assert.equal(RUNBOOK.includes("test ! -e ../QUIET"), false);
  assert.equal(COPY_SETUP.includes("test ! -e ../QUIET"), false);
});

test("runbook says who runs every step", () => {
  assert.match(RUNBOOK, /assistant in the live-site thread/);
  assert.match(RUNBOOK, /owner\*\*\s+runs only `node golive\/keys\.mjs`/);
  assert.match(RUNBOOK, /owner\*\*\s+.*makes the first admin/is);
  for (const number of ["1", "2", "3", "4", "5", "6"]) {
    const match = RUNBOOK.match(
      new RegExp(`### Step ${number} — [^\\n]+\\n([\\s\\S]*?)(?=\\n### |\\n## |$)`),
    );
    assert.ok(match, `Step ${number} heading exists`);
    assert.match(match[1], /\*\*Who: (releaser|owner)/, `Step ${number} says who does it`);
  }
  for (const letter of ["A", "B", "C", "D", "E", "F", "G"]) {
    const match = RUNBOOK.match(
      new RegExp(`### ${letter}\\. [^\\n]+\\n([\\s\\S]*?)(?=\\n### |\\n## |$)`),
    );
    assert.ok(match, `Way back ${letter} heading exists`);
    assert.match(match[1], /\*\*Who: releaser/, `Way back ${letter} says who does it`);
  }
  for (const number of ["1", "2", "3", "4", "5", "6"]) {
    assert.match(
      COPY_SETUP,
      new RegExp(`${number}\\. \\*\\*[^\\n]*Who: (releaser|owner)`, "i"),
      `copy setup step ${number} says who does it`,
    );
  }
});

test("both runbook pages set the relay 0.8.1 EDGE and site 0.5.1 SITE_EDGE paths at the top and use them after that", () => {
  for (const [name, text] of [
    ["RUNBOOK", RUNBOOK],
    ["RELEASE-ONE-PAGE", ONE_PAGE],
  ]) {
    const edgeIndex = text.indexOf(EDGE_LINE);
    assert.ok(edgeIndex >= 0, `${name} sets EDGE to the 0.8.1 path`);
    assert.ok(edgeIndex < 600, `${name} puts EDGE at the top`);
    const siteEdgeIndex = text.indexOf(SITE_EDGE_LINE);
    assert.ok(siteEdgeIndex >= 0, `${name} sets SITE_EDGE to the 0.5.1 path`);
    assert.ok(siteEdgeIndex < 600, `${name} puts SITE_EDGE at the top`);
    const pathLines = text.split("\n").filter((line) => line.includes("telnyx-edge"));
    assert.deepEqual(pathLines, [EDGE_LINE, SITE_EDGE_LINE], `${name} has only the two CLI paths`);
    assert.ok(text.indexOf("$EDGE", edgeIndex + EDGE_LINE.length) > edgeIndex, `${name} uses $EDGE after the EDGE line`);
    assert.ok(
      text.indexOf("$SITE_EDGE", siteEdgeIndex + SITE_EDGE_LINE.length) > siteEdgeIndex,
      `${name} uses $SITE_EDGE after the SITE_EDGE line`,
    );
  }
});

test("release papers say the site ships packed with 0.5.1 and the relay with 0.8.1", () => {
  for (const [name, text] of [
    ["RUNBOOK", RUNBOOK],
    ["RELEASE-ONE-PAGE", ONE_PAGE],
    ["HANDOVER", HANDOVER],
  ]) {
    assert.match(text, /pack-site\.sh/, `${name} tells the releaser to pack the site`);
    assert.match(text, /pack-relay\.sh/, `${name} tells the releaser to pack the relay`);
    assert.match(text, /166\.2 MB, over the 50 MB\s+limit/, `${name} says why 0.8.1 from the repo root fails`);
    assert.match(text, /7 minutes/, `${name} gives the site build time (7 minutes)`);
    assert.match(text, /404/, `${name} says pages answer 404 during the site switch`);
    assert.match(text, /about 1 minute|1 minute of 404/, `${name} gives the 404 switch time (about 1 minute)`);
    assert.match(text, /8 minutes/, `${name} gives the measured site ship time (about 8 minutes)`);
    assert.match(text, /1\.5 minutes/, `${name} gives the relay ship time (1.5 minutes)`);
    assert.match(text, /missed calls/, `${name} says the owner accepts missed calls during a release`);
    assert.match(text, /nobody is on a call/, `${name} says ship only when nobody is on a call`);
    assert.match(text, /shorten/, `${name} says no work is being done to shorten the switch`);
    assert.match(text, /relay\/src/, `${name} says relay/src stays`);
    assert.match(text, /no pack(?:ing)?(?: is)? needed|No pack is needed/i, `${name} says way back needs no pack`);
  }
  for (const [name, text] of [
    ["RUNBOOK", RUNBOOK],
    ["RELEASE-ONE-PAGE", ONE_PAGE],
  ]) {
    assert.match(text, /pack-site\.sh <release-commit>/, `${name} has the pack-site command`);
    assert.match(text, /\(cd \.\.\/release-backup\/site-<release-commit> && \$SITE_EDGE ship --timeout 20m\)/, `${name} ships the packed site with SITE_EDGE`);
    assert.match(text, /pack-relay\.sh <release-commit>/, `${name} has the pack-relay command`);
    assert.match(text, /\(cd \.\.\/release-backup\/relay-<release-commit>\/relay && \$EDGE ship --timeout 20m\)/, `${name} ships the packed relay with EDGE`);
  }
});

test("release papers require the private GitHub check before ship and release-match after ship", () => {
  for (const [name, text] of [
    ["RUNBOOK", RUNBOOK],
    ["RELEASE-ONE-PAGE", ONE_PAGE],
    ["HANDOVER", HANDOVER],
  ]) {
    assert.match(text, /git fetch github/, `${name} fetches the private GitHub remote`);
    assert.match(text, /git branch --remotes --contains/, `${name} checks the remote contains the commit`);
    assert.match(text, /private GitHub/, `${name} names the private GitHub repository`);
    assert.match(text, /Rob's own OK/, `${name} says a push needs Rob's own OK`);
    assert.match(text, /release-match\.mjs <release-commit>/, `${name} has the release-match command`);
    assert.match(text, /relayVersion/, `${name} names the relay health commit field`);
  }
  const there = section(ONE_PAGE, "There");
  const githubCheck = there.indexOf("git branch --remotes --contains");
  const oldRelayPack = there.indexOf("pack-old-relay.sh c564f69");
  const relayPack = there.indexOf("pack-relay.sh <release-commit>");
  const relayShip = there.indexOf("$EDGE ship --timeout 20m");
  const releaseMatch = there.indexOf("release-match.mjs <release-commit>");
  const siteCheck = there.indexOf("check-live.mjs --after site");
  assert.ok(githubCheck >= 0 && githubCheck < relayPack, "GitHub check is before the relay pack and ship");
  assert.ok(oldRelayPack >= 0 && oldRelayPack < relayPack, "old sound program pack comes before the relay pack");
  assert.ok(relayPack >= 0 && relayPack < relayShip, "relay pack comes before relay ship");
  assert.ok(siteCheck >= 0 && siteCheck < releaseMatch, "release-match runs after the site ship check");
});

test("no release paper has a relay rollback command; papers pack the old sound program and name what stays behind", () => {
  const papers = [
    ...readdirSync("golive")
      .filter((name) => name.endsWith(".md"))
      .map((name) => `golive/${name}`),
    ...readdirSync("golive/copy")
      .filter((name) => name.endsWith(".md"))
      .map((name) => `golive/copy/${name}`),
  ];
  for (const file of papers) {
    const text = readFileSync(file, "utf8");
    assert.doesNotMatch(text, /\b(?:telnyx-edge|\$EDGE)\s+rollback\s+(?:cc-audio-relay\b|<[^>]*relay)/i, `${file} has no relay rollback command with EDGE`);
    assert.doesNotMatch(text, /\brollback\s+cc-audio-relay\b/i, `${file} has no rollback cc-audio-relay command`);
    assert.doesNotMatch(text, /previous-relay-revision/i, `${file} has no previous-relay-revision rollback target`);
  }
  for (const [name, raw] of [
    ["RUNBOOK", RUNBOOK],
    ["RELEASE-ONE-PAGE", ONE_PAGE],
    ["HANDOVER", HANDOVER],
  ]) {
    const flat = raw.replace(/\s+/g, " ");
    assert.match(flat, /pack-old-relay\.sh/, `${name} tells the releaser to pack the old sound program`);
    assert.match(flat, /c564f69/, `${name} names the old sound program commit`);
    assert.match(flat, /relay-old/, `${name} names the old sound program folder`);
    assert.match(flat, /\/health`? is 200|`\/health` is 200|`\/health` 200/i, `${name} gives relay health 200 on the way back`);
    assert.match(flat, /no `?relayVersion`?|reports no `?relayVersion`?/i, `${name} says the old program reports no relayVersion`);
    assert.match(flat, /StatefulActor/, `${name} names the StatefulActor rejection reason`);
    assert.match(flat, /relay revisions are only for reading|relay revision[^.]*is for reading only/i, `${name} says relay revisions are only for reading`);
    assert.match(flat, /CenterActor`? and `?SenderActor|CenterActor`\/`SenderActor/i, `${name} names the actor types that stay behind`);
    assert.match(flat, /storage and alarms/i, `${name} says the actor types keep their storage and alarms`);
    assert.match(flat, /keep running their new code/i, `${name} gives the hosted fact that actor types keep running their new code`);
    assert.match(flat, /changeover-request\.mjs clear/, `${name} uses changeover-request.mjs clear on the way back`);
    assert.match(flat, /9:25 to 9:37 PM ET/, `${name} records the hosted copy way-back result`);
    assert.doesNotMatch(flat, /and no code/i, `${name} no longer says actor types have no code`);
  }
  assert.match(RUNBOOK, /Hosted result: way back and forward again both worked on the copy at 9:25 to 9:37 PM ET/, "RUNBOOK has the hosted copy way-back result");
  assert.match(RUNBOOK, /### Step 2 — Pack the old sound program before anything ships/, "RUNBOOK packs the old sound program in forward Step 2");
  const runbookOldPack = RUNBOOK.indexOf("pack-old-relay.sh c564f69");
  const runbookRelayShip = RUNBOOK.indexOf("$EDGE ship --timeout 20m");
  assert.ok(runbookOldPack >= 0 && runbookOldPack < runbookRelayShip, "RUNBOOK packs the old sound program before the relay ships");
  const there = section(ONE_PAGE, "There");
  const onePageOldPack = there.indexOf("pack-old-relay.sh c564f69");
  const onePageRelayShip = there.indexOf("$EDGE ship --timeout 20m");
  assert.ok(onePageOldPack >= 0 && onePageOldPack < onePageRelayShip, "one page packs the old sound program before the relay ships");
  assert.match(there, /pack-old-relay\.sh[^\n]*dry bundle/i, "one page checks the old sound bundle in the forward step");
  assert.match(RUNBOOK, /pack-old-relay\.sh[\s\S]{0,1200}dry bundle/i, "RUNBOOK checks the old sound bundle in the forward step");
  assert.match(RUNBOOK, /types `CenterActor` and `SenderActor` keep running their new code with their storage and alarms/i, "RUNBOOK says plainly what stays behind after the way back");
});

test("release papers carry the shipping facts: hung ship, old site with new relay, package size, live revisions, first real call", () => {
  for (const [name, raw] of [
    ["RUNBOOK", RUNBOOK],
    ["RELEASE-ONE-PAGE", ONE_PAGE],
    ["HANDOVER", HANDOVER],
  ]) {
    const text = raw.replace(/\s+/g, " ");
    assert.match(text, /Status monitoring timed out after 20m0s/, `${name} quotes the hung ship log line`);
    assert.match(text, /40 minutes/, `${name} says building can last 40 minutes`);
    assert.match(text, /HTTP 409|409/, `${name} names the 409 from a second ship`);
    assert.match(text, /deployments/, `${name} says to check deployments <function>`);
    assert.match(text, /build failed, deployed or building/i, `${name} says what deployments reports`);
    assert.match(text, /every 3 minutes/i, `${name} says retry every 3 minutes while 409`);
    assert.match(text, /do not change the package/i, `${name} says do not change the package`);
    assert.match(text, /old version keeps answering/i, `${name} says the old version keeps answering`);
    assert.match(text, /nothing is down/i, `${name} says nothing is down`);
    assert.match(text, /failed by itself/i, `${name} says the hung build can fail by itself`);
    assert.doesNotMatch(text, /no test proves an old-site call works with the new relay/i, `${name} no longer says no test proves old site with new relay`);
    assert.match(text, /old-site-between/i, `${name} names the local old-site-between test`);
    assert.match(text, /proves an old-site call works with the new relay/i, `${name} says the local test proves old site with new relay`);
    assert.match(text, /room-route/i, `${name} names the relay room-route tests that exist`);
    assert.match(text, /old[- ]site[^.]*\/health|\/health[^.]*old[- ]site/i, `${name} names the old site /health check`);
    assert.match(text, /10 MB/, `${name} gives the package size (about 10 MB)`);
    assert.match(text, /2,000 files/, `${name} says the package is under 2,000 files`);
    assert.match(text, /released commit/, `${name} says page and /health versions must be the released commit`);
    assert.match(text, /5298e3b69b5c/, `${name} gives site revision 5298e3b69b5c`);
    assert.match(text, /39c0892ca5fd/, `${name} gives relay revision 39c0892ca5fd`);
    assert.match(text, /revisions/, `${name} says to check revisions before release`);
    assert.match(text, /do not trust this note/i, `${name} says do not trust the revision note`);
    assert.match(text, /live team/i, `${name} says the live team makes the first real call`);
    assert.match(text, /one real call on the live (?:number|line)/i, `${name} says the first check is one real call on the live number`);
    assert.match(text, /Answer, Hold and Resume times|Answer, Hold and Resume/i, `${name} says then Answer, Hold and Resume times`);
  }
});

test("runbook documents the between-ships old-site test and both relay proof hosts", () => {
  assert.ok(existsSync("tools/softphone-tests/local/t-old-site-between.cjs"), "old-site-between test exists");
  assert.ok(existsSync("tools/softphone-tests/local/run-all.cjs"), "local runner exists");
  assert.match(
    RUNBOOK,
    /node tools\/softphone-tests\/local\/run-all\.cjs --app-dir=\.\.\/save-oldsite \\\n  --app-port=3171 --relay=real --skip-build --only=old-site-between/,
    "RUNBOOK has the new-relay old-site-between command",
  );
  assert.match(
    RUNBOOK,
    /node tools\/softphone-tests\/local\/run-all\.cjs --app-dir=\.\.\/save-oldsite \\\n  --app-port=3171 --relay=real --relay-script=\.\.\/save-oldsite\/tools\/softphone-proof\/relay\.mjs \\\n  --skip-build --only=old-site-between/,
    "RUNBOOK has the old-relay way-back command",
  );
});

test("runbook and one page name --database-id on every changeover-request command", () => {
  for (const [name, text] of [
    ["RUNBOOK", RUNBOOK],
    ["RELEASE-ONE-PAGE", ONE_PAGE],
  ]) {
    for (const command of ["import", "clear"]) {
      const lines = text.split("\n");
      const matches = [];
      for (let i = 0; i < lines.length; i += 1) {
        const match = lines[i].match(
          new RegExp(`node scripts/changeover-request\\.mjs ${command}\\b`),
        );
        if (!match) continue;
        let full = lines[i];
        if (full.trimEnd().endsWith("\\") && lines[i + 1]) {
          full += `\n${lines[i + 1]}`;
        }
        matches.push(full);
      }
      assert.ok(matches.length >= 1, `${name} has a ${command} command`);
      for (const match of matches) {
        assert.ok(
          match.includes(`--database-id ${LIVE_DB}`),
          `${name} ${command} names the live database id: ${match}`,
        );
      }
    }
  }
});

test("release one page is two sections, There then Back, with a stop check after each step", () => {
  assert.equal(ONE_PAGE.split("\n")[0], "# Release one page");
  const thereIndex = ONE_PAGE.indexOf("## There\n");
  const backIndex = ONE_PAGE.indexOf("## Back\n");
  assert.ok(thereIndex >= 0, "There heading exists");
  assert.ok(backIndex > thereIndex, "Back heading follows There");
  assert.equal((ONE_PAGE.match(/^## /gm) ?? []).length, 2, "only There and Back headings");
  let total = 0;
  for (const name of ["There", "Back"]) {
    const lines = numberedItems(section(ONE_PAGE, name));
    let count = 0;
    for (let i = 0; i < lines.length; i += 1) {
      const match = lines[i].match(/^(\d+)\. (.*)$/);
      if (!match) continue;
      count += 1;
      total += 1;
      assert.equal(Number(match[1]), count, `${name} step ${count} is numbered in order`);
      assert.match(match[2], /^(Releaser|Owner|Live team):/, `${name} step ${count} says who does it`);
      assert.match(match[2], /`[^`]+`/, `${name} step ${count} gives the command`);
      assert.match(match[2], / — .*\d.*(?:s|min)/, `${name} step ${count} has an expected time`);
      assert.match(match[2], /good:/i, `${name} step ${count} says what good looks like`);
      assert.ok(
        (lines[i + 1] ?? "").startsWith("stop here if "),
        `${name} step ${count} says what to do if not`,
      );
    }
    assert.ok(count >= (name === "There" ? 20 : 9), `${name} has the full list of steps`);
  }
  assert.ok(total <= 45, `one-page sheet has at most 45 numbered lines (has ${total})`);
  assert.equal(ONE_PAGE.includes("QUIET"), false);
  assert.equal(/CENTER_SECRET|SECRET=|_KEY=|\.env\b/.test(ONE_PAGE), false);
});

test("release one page commands are in release order and cover the test call and Answer timing", () => {
  const there = section(ONE_PAGE, "There");
  const back = section(ONE_PAGE, "Back");
  const inOrder = (text, needles, label) => {
    let cursor = -1;
    for (const needle of needles) {
      const index = text.indexOf(needle, cursor + 1);
      assert.ok(index > cursor, `${label} contains ${needle} in order`);
      cursor = index;
    }
  };
  inOrder(
    there,
    [
      "`git status --short",
      "git branch --remotes --contains <release-commit>",
      "node golive/keys.mjs --check",
      "$EDGE secrets list",
      "`node golive/keys.mjs`",
      "func.toml",
      "relay/telnyx.toml",
      "relay/package.json",
      "esbuild src/index.ts",
      "cursor/identity",
      "bash golive/pack-old-relay.sh c564f69 ../release-backup/relay-old",
      "mkdir -p ../release-backup",
      `$EDGE revisions list contact-center`,
      `$EDGE revisions list cc-audio-relay`,
      "bash golive/pack-relay.sh <release-commit>",
      "(cd ../release-backup/relay-<release-commit>/relay && $EDGE ship --timeout 20m)",
      "https://audio-relay.example.com/health",
      "$EDGE revisions list cc-audio-relay",
      "$EDGE actors list",
      "node golive/check-live.mjs --after relay",
      "bash golive/pack-site.sh <release-commit>",
      "du -sh ../release-backup/site-<release-commit>",
      "find ../release-backup/site-<release-commit> -type f | wc -l",
      "node golive/check-live.mjs --after relay",
      `${LIVE_DB} --remote -o ../release-backup/live-before.sql`,
      "sqlite3 ../release-backup/live-before.sqlite < ../release-backup/live-before.sql",
      "sqlite_master",
      "node scripts/changeover.mjs --db ../release-backup/live-before.sqlite --from <live-commit> --dry-run",
      "node scripts/changeover.mjs --db ../release-backup/live-before.sqlite --from <live-commit> --apply",
      "node scripts/changeover-request.mjs import",
      "changeover-import-patch-<id>-1.sql",
      "changeover-import-patch-<id>.sql",
      "changeover-request-<id>.sql",
      "sleep 15",
      "changeover-status-<id>.sql",
      "center-records-cleanup.sql",
      "node golive/check-live.mjs --after import",
      "$SITE_EDGE ship --timeout 20m",
      "until curl -fsS https://contact-center.example.com/health",
      "node golive/check-live.mjs --after site",
      "../release-backup/live-after-gap.sql",
      "sqlite3 ../release-backup/live-after-gap.sqlite < ../release-backup/live-after-gap.sql",
      "node golive/window-check.mjs ../release-backup/live-before.sqlite ../release-backup/live-after-gap.sqlite",
      "node golive/release-match.mjs <release-commit>",
      "open https://contact-center.example.com/",
      "Test call",
      "node golive/answer-time.mjs --out ../release-backup/answer-time-new.json --label new",
      "node golive/answer-time.mjs --compare golive/evidence/answer-time-full-world.json ../release-backup/answer-time-new.json --labels baseline,new",
    ],
    "There",
  );
  assert.ok(
    there.indexOf("Test call") > there.indexOf("open https://contact-center.example.com/"),
    "test call follows the first-admin step",
  );
  assert.match(there, /Test call[\s\S]*answer-time\.mjs --out[\s\S]*answer-time\.mjs --compare/);
  inOrder(
    back,
    [
      "(cd ../release-backup/relay-old/relay && $EDGE ship --timeout 20m)",
      "node scripts/changeover-request.mjs clear --database-id",
      "changeover-request-<id>.sql",
      "sleep 15",
      "changeover-status-<id>.sql",
      "../release-backup/live-after.sql",
      "sqlite3 ../release-backup/live-after.sqlite < ../release-backup/live-after.sql",
      "node scripts/changeover-back.mjs",
      "old-tables-patch-1.sql",
      "old-tables-patch-2.sql",
      "old-tables-patch*.sql",
      "$EDGE rollback contact-center <previous-site-revision>",
      "(cd ../release-backup/relay-old/relay && $EDGE ship --timeout 20m)",
      "Verify old site login",
    ],
    "Back",
  );
  const earlyRelay = back.indexOf("(cd ../release-backup/relay-old/relay && $EDGE ship --timeout 20m)");
  const exportRequest = back.indexOf("node scripts/changeover-request.mjs clear");
  assert.ok(earlyRelay >= 0 && earlyRelay < exportRequest, "relay-only old sound ship is before the full way back");
  const siteRollback = back.indexOf("$EDGE rollback contact-center");
  const relayReturn = back.lastIndexOf("(cd ../release-backup/relay-old/relay && $EDGE ship --timeout 20m)");
  assert.ok(siteRollback > back.indexOf("old-tables-patch-1.sql"), "site rollback is on the way back");
  assert.ok(relayReturn > siteRollback, "relay old sound ship follows the site rollback");
});

test("release papers pack and ship early, shorten the gap, prove the order and map the way back stops", () => {
  const ordered = [
    "bash golive/pack-old-relay.sh c564f69",
    "bash golive/pack-relay.sh <release-commit>",
    "(cd ../release-backup/relay-<release-commit>/relay && $EDGE ship --timeout 20m)",
    "node golive/check-live.mjs --after relay",
    "bash golive/pack-site.sh <release-commit>",
    "node golive/check-live.mjs --after relay",
    `${LIVE_DB} --remote -o ../release-backup/live-before.sql`,
    "--dry-run --json",
    "--apply --json",
    "node scripts/changeover-request.mjs import",
    "node golive/check-live.mjs --after import",
    "$SITE_EDGE ship --timeout 20m",
  ];
  for (const [name, text] of [
    ["RUNBOOK", RUNBOOK],
    ["RELEASE-ONE-PAGE", ONE_PAGE],
  ]) {
    const flat = text.replace(/\\\s*\n\s*/g, " ").replace(/\s+/g, " ");
    let cursor = -1;
    for (const needle of ordered) {
      const index = flat.indexOf(needle, cursor + 1);
      assert.ok(index > cursor, `${name} runs ${needle} in the shorter-gap order`);
      cursor = index;
    }
    assert.match(flat, /about \*\*13 minutes\*\*/, `${name} gives the shorter gap as about 13 minutes`);
    assert.match(
      flat,
      /Staff must not use the old site from the export until the new site is up/,
      `${name} says staff must not use the old site in the gap`,
    );
    assert.match(flat, /recordings and messages[^.]*shared/, `${name} says recordings and messages are shared`);
    for (const table of [
      "runtime_calls",
      "runtime_legs",
      "runtime_callbacks",
      "call_drafts",
      "runtime_config",
      "telnyx_settings",
      "agent_endpoints",
      "number_routes",
    ]) {
      assert.match(flat, new RegExp(table), `${name} names the old table ${table} for gap work`);
    }
    assert.match(flat, /pack scripts[^.]*never ship|never ship[^.]*never touch live data/i, `${name} says pack scripts never ship`);
    assert.match(flat, /relay\/src\/index\.ts/, `${name} cites the relay router code`);
    assert.match(flat, /new Center is empty and idle until(?: the)? import/, `${name} says the new Center is empty and idle until import`);
    assert.match(flat, /read-only/, `${name} says the Center changeover poll is read-only`);
    assert.match(flat, /lib\/center\/changeover-requests\.mjs/, `${name} cites the Center poll code`);
    assert.match(flat, /tests\/changeover-requests\.test\.mjs/, `${name} cites the changeover request test`);
    assert.match(flat, /old-site-between/, `${name} cites the old-site-between proof`);
    assert.match(flat, /7a040c9/, `${name} records where old-site-between passed`);
    assert.match(flat, /speaks against this order/i, `${name} says nothing speaks against the new order`);
  }
  const beforeStart = (RUNBOOK.match(/## Before you start: checks with commands\n([\s\S]*?)(?=\n## )/) ?? [])[1] ?? "";
  assert.ok(beforeStart.length > 0, "before-you-start section exists");
  assert.match(beforeStart, /mkdir -p \.\.\/release-backup/, "before-you-start makes the backup folder");
  assert.doesNotMatch(beforeStart, /sqldb export/, "the export command is in switch Step 4, not before you start");
  const wayB = (RUNBOOK.match(/### B\. [^\n]+\n([\s\S]*?)(?=\n### |\n## |$)/)?.[1] ?? "").replace(/\s+/g, " ");
  assert.match(wayB, /after the export, dry run or apply/i, "way back B covers stops after export, dry run or apply");
  assert.match(wayB, /site pack/i, "way back B covers a stop after the site pack");
  const wayC = (RUNBOOK.match(/### C\. [^\n]+\n([\s\S]*?)(?=\n### |\n## |$)/)?.[1] ?? "").replace(/\s+/g, " ");
  assert.match(wayC, /after the import request/i, "way back C covers stops in the import step");
  assert.match(wayC, /before the site ship/i, "way back C is before the site ship");
  assert.match(wayC, /after status `done`/i, "way back C covers after status done and cleanup");
  assert.match(ONE_PAGE, /only if the site has not shipped yet[^)]*(?:export|import)/, "one-page way back 1 covers the pre-site stops");
});

test("release papers run the second export and window-check after the site check and extend way back D", () => {
  assert.ok(existsSync("golive/window-check.mjs"), "window-check.mjs exists");
  for (const [name, text] of [
    ["RUNBOOK", RUNBOOK],
    ["RELEASE-ONE-PAGE", ONE_PAGE],
  ]) {
    const flat = text.replace(/\\\s*\n\s*/g, " ").replace(/\s+/g, " ");
    assert.match(flat, /live-after-gap\.sql/, `${name} names the second export file`);
    assert.match(
      flat,
      /sqlite3 \.\.\/release-backup\/live-after-gap\.sqlite < \.\.\/release-backup\/live-after-gap\.sql/,
      `${name} unpacks the second export`,
    );
    assert.match(
      flat,
      /node golive\/window-check\.mjs \.\.\/release-backup\/live-before\.sqlite \.\.\/release-backup\/live-after-gap\.sqlite/,
      `${name} runs window-check with the two sqlite exports`,
    );
    const siteCheck = flat.indexOf("node golive/check-live.mjs --after site");
    const secondExport = flat.indexOf("live-after-gap.sql");
    const windowCheck = flat.indexOf("window-check.mjs");
    const releaseMatch = flat.indexOf("node golive/release-match.mjs <release-commit>", windowCheck + 1);
    assert.ok(siteCheck >= 0, `${name} has the after-site check command`);
    assert.ok(siteCheck < secondExport, `${name} puts the second export after the site check`);
    assert.ok(secondExport < windowCheck, `${name} runs window-check after the second export`);
    assert.ok(windowCheck < releaseMatch, `${name} runs window-check before release-match`);
    assert.match(flat, /exits 0 when nothing changed|window-check exits 0/i, `${name} says exit 0 means no gap writes`);
    assert.match(flat, /exit 3|exits 3/i, `${name} says exit 3 means old-site writes in the gap`);
    assert.match(flat, /ids and times only/i, `${name} says window-check prints ids and times only`);
    assert.match(flat, /person must call back/i, `${name} names the callback call-back duty`);
    assert.match(flat, /look(?:ing)?[^.]{0,40}up by (?:that|its|id)/i, `${name} says to look the callback up by id`);
  }
  const wayD = (RUNBOOK.match(/### D\. [^\n]+\n([\s\S]*?)(?=\n### |\n## |$)/)?.[1] ?? "").replace(/\s+/g, " ");
  assert.match(wayD, /window-check\.mjs/, "way back D covers a window-check exit 3");
  assert.match(wayD, /roll back the site then the relay directly/i, "way back D keeps the direct rollback when there is no new-site work");
  assert.match(wayD, /full way back \(steps 1–6\)/, "way back D requires the full way back when there is new-site work");
  assert.match(wayD, /person must call back each new callback/i, "way back D says a person must call back new callbacks");
});

test("runbook and one page stop on unfinished calls and name old stale calls one by one", () => {
  for (const [name, text] of [
    ["RUNBOOK", RUNBOOK],
    ["RELEASE-ONE-PAGE", ONE_PAGE],
  ]) {
    assert.match(
      text,
      /ringing, queued, in the menu, talking or in transfer|ringing\/queued\/menu\/talking\/transfer/,
      `${name} lists the unfinished call states`,
    );
    assert.match(text, /id and state only/i, `${name} names calls by id and state only`);
    assert.match(text, /--stale-call/, `${name} documents --stale-call`);
    assert.match(text, /older than 6 h(?:ours)?/i, `${name} says older than 6 hours`);
    assert.match(text, /never guess/i, `${name} forbids guessing`);
  }
  assert.match(
    RUNBOOK,
    /import request refuses before creating any file or changing any Center record/i,
  );
  assert.match(RUNBOOK, /Add one `--stale-call <id>` per confirmed old call/);
  assert.match(
    RUNBOOK,
    /node scripts\/changeover-request\.mjs import --db \.\.\/release-backup\/live-before\.sqlite \\\n  --stale-call <id> --database-id 00000000-0000-4000-8000-000000000003/,
  );
  assert.match(
    RUNBOOK,
    /node scripts\/changeover\.mjs --db \.\.\/release-backup\/live-before\.sqlite \\\n\s+--from <live-commit> --apply --json/,
  );
  const there = section(ONE_PAGE, "There");
  assert.match(
    there,
    /stop here if it reports `LIVE_CALLS_PRESENT`[^\n]*ringing\/queued\/menu\/talking\/transfer/,
  );
  assert.match(
    there,
    /stop here if it refuses;[^\n]*unfinished call \(ringing\/queued\/menu\/talking\/transfer\) refuses before writing anything/,
  );
  assert.match(there, /adding one `--stale-call ID` per call to import it as ended/);
});

test("runbook explains split patches, half-loaded import, repeatable way-back parts, and Answer timing", () => {
  assert.match(RUNBOOK, /changeover-import-patch-<id>-1\.sql/);
  assert.match(RUNBOOK, /half-loaded `center_records` is harmless/i);
  assert.match(RUNBOOK, /Center compares the\s+full count and hash/i);
  assert.match(RUNBOOK, /old-tables-patch-1\.sql/);
  assert.match(RUNBOOK, /Each part can run\s+twice safely/i);
  assert.match(RUNBOOK, /run that same part again/i);
  assert.match(RUNBOOK, /node golive\/answer-time\.mjs --out/);
  assert.match(RUNBOOK, /--compare golive\/evidence\/answer-time-full-world\.json/);
  assert.match(RUNBOOK, /--labels baseline,new/);
  assert.match(RUNBOOK, /Place a test inbound call[\s\S]*answer-time\.mjs/);
});

function markdownCommandLines(markdown) {
  const lines = markdown.split("\n");
  const proseLines = [];
  const commands = [];
  let fence = null;
  const flushFence = () => {
    let current = null;
    const push = () => {
      if (current) {
        const command = current.text.trim();
        if (command) commands.push({ line: current.line, command });
        current = null;
      }
    };
    for (const { line, text: raw } of fence) {
      const trimmed = raw.trim();
      if (!current && !trimmed) continue;
      const continued = /\\\s*$/.test(raw);
      const part = raw.replace(/\\\s*$/, "").trim();
      if (current) current.text += ` ${part}`;
      else current = { line, text: part };
      if (!continued) push();
    }
    push();
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^\s*```/.test(line)) {
      if (fence) {
        flushFence();
        fence = null;
      } else {
        fence = [];
      }
      proseLines.push("");
    } else if (fence) {
      fence.push({ line: index + 1, text: line });
      proseLines.push("");
    } else {
      proseLines.push(line);
    }
  }
  const prose = proseLines.join("\n");
  for (const match of prose.matchAll(/`([^`]+)`/g)) {
    const command = match[1].replace(/\s+/g, " ").trim();
    if (!/^(?:node|bash|sh)\s/.test(command)) continue;
    commands.push({ line: prose.slice(0, match.index).split("\n").length, command });
  }
  return commands;
}

function shellSegments(command) {
  let text = command.trim();
  if (text.startsWith("(") && text.endsWith(")")) text = text.slice(1, -1).trim();
  const segments = [];
  let current = "";
  let quote = null;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      current += char;
      if (char === quote && text[index - 1] !== "\\") quote = null;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      current += char;
      continue;
    }
    if (text.startsWith("&&", index) || text.startsWith("||", index)) {
      segments.push(current.trim());
      current = "";
      index += 1;
      continue;
    }
    if (char === ";" || char === "|") {
      segments.push(current.trim());
      current = "";
      continue;
    }
    current += char;
  }
  segments.push(current.trim());
  return segments
    .filter(Boolean)
    .map((segment) => segment.replace(/^\(\s*/, "").replace(/\s*\)$/, ""));
}

test("every script command in golive and copy docs runs with its program, an existing file and real options", () => {
  const files = [
    ...readdirSync("golive")
      .filter((name) => name.endsWith(".md"))
      .map((name) => `golive/${name}`),
    ...readdirSync("golive/copy")
      .filter((name) => name.endsWith(".md"))
      .map((name) => `golive/copy/${name}`),
  ];
  const scriptToken = /^(?!\/)[A-Za-z0-9_./-]+\.(?:sh|mjs|cjs)$/;
  const failures = [];
  let checked = 0;
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    for (const candidate of markdownCommandLines(text)) {
      for (const segment of shellSegments(candidate.command)) {
        const tokens = segment.split(/\s+/).filter(Boolean);
        let index = 0;
        while (tokens[index] && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index])) index += 1;
        const first = tokens[index];
        if (!first) continue;
        let program = null;
        let script = null;
        if (first === "node" || first === "bash" || first === "sh") {
          program = first;
          if (scriptToken.test(tokens[index + 1] ?? "")) script = tokens[index + 1];
        } else if (scriptToken.test(first)) {
          script = first;
        }
        if (!script) continue;
        checked += 1;
        const expected = script.endsWith(".sh") ? "bash" : "node";
        if (program !== expected) {
          failures.push(
            `${file}:${candidate.line}: ${script} must start with ${expected} (got ${program ?? "no program"}): ${candidate.command}`,
          );
        }
        if (!existsSync(script)) {
          failures.push(`${file}:${candidate.line}: ${script} does not exist`);
          continue;
        }
        const source = readFileSync(script, "utf8");
        for (const token of tokens.slice(index + (program ? 2 : 1))) {
          const option = token.match(/^--[a-z][a-z0-9-]*/)?.[0];
          if (!option) continue;
          const escaped = option.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          if (!new RegExp(`${escaped}(?![A-Za-z0-9-])`).test(source)) {
            failures.push(`${file}:${candidate.line}: ${script} has no option ${option}`);
          }
        }
      }
    }
  }
  assert.ok(checked >= 20, `expected at least 20 script command lines, found ${checked}`);
  assert.deepEqual(failures, []);
});
